import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { GoalLimitError, isGoalBook, matchesWriteKind, project, writeEvents, type GoalBook, type GoalRead, type GoalResult,
  type GoalWrite } from "../shared/goals.ts";

const schema = `CREATE TABLE books (
  host TEXT NOT NULL, account TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (host, account)
) STRICT`;
const maxBytes = 1024 * 1024;
const unavailable = { ok: false, code: "unavailable" } as const;
type CheckedWrite = { input: GoalWrite; ownerVisible: boolean };

function openSchema(db: DatabaseSync) {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  const rows = db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 2").all();
  if (version === 0 && rows.length === 0) {
    db.exec(schema);
    db.exec("PRAGMA user_version = 1");
    return true;
  }
  return version === 1 && rows.length === 1 && rows[0].sql === schema;
}

function transact(db: DatabaseSync, { hostId, accountId }: GoalRead, write?: CheckedWrite): GoalResult {
  if (!openSchema(db)) return unavailable;
  const row = db.prepare(`SELECT CASE WHEN length(CAST(payload AS BLOB)) <= ? THEN CAST(payload AS BLOB) END AS payload
    FROM books WHERE host = ? AND account = ?`).get(maxBytes, hostId, accountId);
  let book: GoalBook = { version: 1, hostId, accountId, revision: 0, events: [] };
  let goals: ReturnType<typeof project> = [];
  if (row) {
    if (!(row.payload instanceof Uint8Array)) return unavailable;
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(row.payload);
    const saved: unknown = JSON.parse(raw);
    if (!isGoalBook(saved) || saved.hostId !== hostId || saved.accountId !== accountId ||
        JSON.stringify(saved) !== raw) return unavailable;
    goals = project(saved);
    book = saved;
  }
  if (!write) return { ok: true, book };

  const { expectedRevision, change } = write.input;
  const additions = writeEvents(write.input);
  if (book.events.some(entry => additions.some(next => next.requestId === entry.requestId))) {
    // A lost response can be retried even after other clients have advanced.
    const matches = matchesWriteKind(book, write.input) && additions.every((next, i) => {
      const saved = book.events[expectedRevision + i];
      return saved?.requestId === next.requestId && isDeepStrictEqual(saved.change, next.change);
    });
    return matches ? { ok: true, book } : { ok: false, code: "invalid" };
  }
  if (!write.ownerVisible) return { ok: false, code: "owner" };
  if (expectedRevision !== book.revision) return { ok: false, code: "stale" };
  // Only guard new writes, against the unmasked book. Historical assignment
  // events (even identical or redacted ones) must keep invalidating reviews.
  if (change.kind === "assign") {
    const goal = goals.find(goal => goal.goalId === change.goalId);
    const task = goal?.tasks.find(task => task.taskId === change.taskId);
    if (task && isDeepStrictEqual(task.owner, change.owner)) return { ok: false, code: "invalid" };
  }
  const at = Date.now();
  for (const next of additions) book.events.push({ ...next, at });
  book.revision = book.events.length;
  const payload = JSON.stringify(book);
  if (!isGoalBook(book) || Buffer.byteLength(payload) > maxBytes) return { ok: false, code: "limit" };
  try {
    project(book);
  } catch (error) {
    return { ok: false, code: error instanceof GoalLimitError ? "limit" : "invalid" };
  }
  db.prepare(`INSERT INTO books(host, account, payload) VALUES(?, ?, ?)
    ON CONFLICT(host, account) DO UPDATE SET payload = excluded.payload`).run(hostId, accountId, payload);
  return { ok: true, book };
}

// No shared in-memory snapshot. Serialize before reading the expected revision,
// never await under the lock, and acknowledge only after a durable commit.
export function accessBook(dataDir: string, scope: GoalRead, write?: CheckedWrite): GoalResult {
  try {
    const sqlite = process.getBuiltinModule("node:sqlite");
    if (!sqlite || !isAbsolute(dataDir)) return unavailable;
    const db = new sqlite.DatabaseSync(join(dataDir, "goals.sqlite"), { timeout: 1000 });
    try {
      db.exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
      const result = transact(db, scope, write);
      db.exec(result.ok ? "COMMIT" : "ROLLBACK");
      return result;
    } finally {
      db.close(); // Also rolls back if decoding, writing or committing failed.
    }
  } catch {
    return unavailable;
  }
}

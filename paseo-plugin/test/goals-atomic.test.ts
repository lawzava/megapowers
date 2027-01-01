import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { goalControl } from "../server/control.ts";

const scope = { hostId: "h", accountId: "a" };
const account = { id: scope.accountId, service: false,
  permissions: ["daemon.manage", "workspace.read", "workspace.write"] };
const context = { account, origin: {},
  paseo: { access: { status: async () => ({ currentAccount: account }) } } };
const create = (id: string, revision = 0) => ({ ...scope, expectedRevision: revision, requestId: id,
  change: { kind: "create", goalId: id, target: "Ship", acceptance: "Tests" } });
const open = (dataDir: string) => goalControl({ host: { id: scope.hostId }, dataDir });
const database = (dataDir: string) => new DatabaseSync(join(dataDir, "goals.sqlite"));

if (!isMainThread) {
  const { dataDir, id } = workerData;
  if (id === "interrupt") {
    const db = database(dataDir);
    db.exec("BEGIN IMMEDIATE; UPDATE books SET payload = 'partial'");
    parentPort.postMessage("uncommitted");
    process.exit(0); // No commit, rollback or explicit close.
  }
  parentPort.postMessage(await open(dataDir).write(create(id), context));
} else {
  function fixture(t) {
    const dataDir = mkdtempSync(join(tmpdir(), "factory-atomic-"));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    return dataDir;
  }

  const revise = { ...create("g").change, kind: "revise", reason: "Changed", evidence: "Note" };
  const plan = (taskId: string) => ({ kind: "plan", goalId: "g", taskId,
    title: "Test", reason: "Split", dependsOn: [] });
  const limit = { ok: false, code: "limit" };

  // Seed the prefix in one update; exercise the actual CAS at and over each limit.
  async function nearLimit(t, changes, prepare?, caller = context) {
    const dataDir = fixture(t);
    const api = open(dataDir);
    const { book } = await api.write(create("g"), context);
    for (const change of changes) {
      book.events.push({ requestId: `r${book.revision++}`, at: Date.now(), change });
    }
    prepare?.(book);
    const db = database(dataDir);
    try {
      db.prepare("UPDATE books SET payload = ?").run(JSON.stringify(book));
    } finally {
      db.close();
    }
    const write = (change, expectedRevision = book.revision) =>
      api.write({ ...scope, expectedRevision, requestId: `r${expectedRevision}`, change }, caller);
    return { book, write, read: () => api.read(scope, caller) };
  }

  test("tracking needs space for all three events and cannot collide with an existing child ID", async t => {
    const agent = { id: "agent", workspaceId: "ws", status: "idle" };
    const caller = { ...context, paseo: { ...context.paseo,
      agents: { ref: () => ({ refresh: async () => ({ agent }) }), list: async () => ({ entries: [{ agent }] }) },
      workspaces: { ref: () => ({ refresh: async () => ({ id: "ws" }) }) } } };
    const track = { ...create("new").change, kind: "track", taskId: "step", title: "Test",
      owner: { agentId: agent.id, workspaceId: agent.workspaceId } };
    const full = await nearLimit(t, Array(2045).fill(revise), undefined, caller);
    assert.deepEqual(await full.write(track), limit);
    assert.deepEqual(await full.read(), { ok: true, book: full.book });
    const collision = await nearLimit(t, [], b => { b.events[0].requestId = "r1_assign"; }, caller);
    assert.deepEqual(await collision.write(track), { ok: false, code: "invalid" });
    assert.deepEqual(await collision.read(), { ok: true, book: collision.book });
  });

  for (const [name, prefix, last, excess] of [
    ["64 goals", Array.from({ length: 62 }, (_, i) => create(`g${i}`).change),
      create("last").change, create("extra").change],
    ["128 steps", Array.from({ length: 127 }, (_, i) => plan(`s${i}`)), plan("last"), plan("extra")],
    ["2048 events", Array(2046).fill(revise), revise, revise],
  ]) {
    test(`${name}: accept the boundary, reject overflow and replay exactly`, async t => {
      const { book, write, read } = await nearLimit(t, prefix);
      const saved = await write(last);
      const revision = book.revision + 1;
      assert.equal(saved.book.revision, revision);
      assert.deepEqual(await write(excess, revision), limit);
      assert.deepEqual(await write({ ...revise, target: "Conflict" }, revision - 2), { ok: false, code: "invalid" });
      assert.deepEqual(await write(last), saved);
      assert.deepEqual(await read(), saved);
      if (name === "64 goals") {
        assert.deepEqual(await write(create("g").change, revision), { ok: false, code: "invalid" });
      } else if (name === "128 steps") {
        assert.deepEqual(await write({ ...excess, dependsOn: ["missing"] }, revision),
          { ok: false, code: "invalid" });
        assert.equal((await write({ ...last, title: "Edited" }, revision)).ok, true);
      }
    });
  }

  test("1 MiB: count UTF-8 bytes, reject one byte over and replay at the boundary", async t => {
    const changes = Array.from({ length: 256 }, () => ({ ...revise }));
    const { book, write, read } = await nearLimit(t, changes, prefix => {
      const event = { requestId: `r${prefix.revision}`, at: Date.now(), change: revise };
      const sample = { ...prefix, revision: prefix.revision + 1, events: [...prefix.events, event] };
      const padding = 1024 * 1024 - Buffer.byteLength(JSON.stringify(sample));
      const chunk = "é".repeat(Math.floor(padding / (2 * changes.length)));
      for (const change of changes) change.evidence += chunk;
      changes[0].reason += "x".repeat(padding - changes.length * Buffer.byteLength(chunk));
    });
    assert.deepEqual(await write({ ...revise, evidence: "Notex" }), limit);
    assert.deepEqual(await read(), { ok: true, book });
    const saved = await write(revise);
    assert.equal(Buffer.byteLength(JSON.stringify(saved.book)), 1024 * 1024);
    assert.deepEqual(await write(revise, saved.book.revision), limit);
    assert.deepEqual(await write(revise), saved);
    assert.deepEqual(await read(), saved);
  });

  test("separate SQLite clients serialize first writes and recover the last acknowledged book", async t => {
    const dataDir = fixture(t);
    async function run(id: string) {
      const thread = new Worker(new URL(import.meta.url), { workerData: { dataDir, id } });
      const [[message], [exit]] = await Promise.all([once(thread, "message"), once(thread, "exit")]);
      assert.equal(exit, 0);
      return message;
    }
    const writes = await Promise.all(["a", "b", "c", "d"].map(run));
    assert.equal(writes.filter(r => r.ok).length, 1);
    assert.equal(writes.filter(r => r.code === "stale").length, 3);
    assert.equal(await run("interrupt"), "uncommitted");
    assert.deepEqual(await open(dataDir).read(scope, context), writes.find(r => r.ok));
    assert.equal((await open(dataDir).write(create("next", 1), context)).book.revision, 2);
  });

  for (const [problem, damage] of [
    ["unknown schema object", "CREATE TABLE sqliteX (v)"],
    ["invalid UTF-8", "UPDATE books SET payload = replace(payload, 'Ship', CAST(x'80' AS TEXT))"],
  ]) {
    test(`preserve storage on ${problem}`, async t => {
      const dataDir = fixture(t);
      const api = open(dataDir);
      assert.equal((await api.write(create("a"), context)).ok, true);
      const db = database(dataDir);
      try {
        db.exec(damage);
        const bytes = () => db.prepare("SELECT hex(payload) AS value FROM books").get().value;
        const before = bytes();
        const unavailable = { ok: false, code: "unavailable" };
        assert.deepEqual(await api.read(scope, context), unavailable);
        assert.deepEqual(await api.write(create("b", 1), context), unavailable);
        assert.equal(bytes(), before);
      } finally {
        db.close();
      }
    });
  }
}

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { elapsed, filters, select, sessions } from "../client/sessions.ts";
import { observeHost } from "../client/directory.ts";
import * as directory from "../client/directory.ts";
import * as work from "../client/sessions.ts";
import * as books from "../client/book.ts";
import { selectedQuestion } from "../client/questions.ts";

function entry(id: string, patch = {}, projectKey = "p") {
  return {
    agent: {
      id, title: `Work ${id}`, provider: "codex", status: "idle", workspaceId: "w",
      createdAt: "2026-01-02T03:04:00Z", updatedAt: "2026-01-02T04:05:00Z",
      labels: {}, pendingPermissions: [], ...patch,
    },
    project: { projectName: "Ledger", workspaceName: "Receipts", projectKey },
  };
}
const page = (entries, hasMore = false) => ({
  entries, pageInfo: { hasMore, nextCursor: hasMore ? "next" : null, prevCursor: null },
});
const parent = (id: string, host?: string) => ({
  labels: { "paseo.parent-agent-id": id, "paseo.parent-server-id": host },
});

test("compact preview belongs to one explicit single-question pick, never a later observation", () => {
  const q = { id: "q", kind: "question", title: "Where?" };
  const row = (...pendingPermissions) => sessions("a", page([entry("a", { pendingPermissions })])).rows[0];
  const original = row(q);
  const pick = target => work.pickedRequest(target, work.triage([target], "", "Attention")[0]?.key);
  const picked = pick(original);
  const begin = () => work.compactPreview(original, picked, true);
  const preview = begin();
  assert.equal(preview(row(q), true), true);
  assert.equal(preview(row(q), true), false);
  assert.equal(work.compactPreview(original, picked, false), undefined);
  assert.equal(work.compactPreview(original, undefined, true), undefined);
  for (const target of [row(), row({ ...q, id: "" }), row(q, q), row(q, { id: "p", kind: "tool" }),
    row({ ...q, kind: "tool" })]) {
    assert.equal(work.compactPreview(target, pick(target), true), undefined);
  }
  for (const [live, compact] of [[row(), true], [row({ ...q, title: "Changed" }), true],
    [row({ ...q, id: "different" }), true], [row(q, q), true], [original, false]]) {
    const take = begin();
    assert.equal(take(live, compact), false);
    assert.equal(take(original, true), false);
  }
});

test("workspace sections keep exact rows, parent, order, signals and the non-request remainder", () => {
  const entries = Array.from({ length: 16 }, (_, i) => entry(`a${i}`, {
    workspaceId: `w${i % 4}`, ...(i === 15 && parent("lead")),
    pendingPermissions: [{ kind: i % 3 ? "tool" : "question", id: `p${i}` }],
  }));
  const { rows } = sessions("a", page([...entries, entry("lead", { status: "running" }),
    entry("failed", { workspaceId: "w2", status: "error" }), entry("wait", { workspaceId: "w3", waitingOn: 2 })]));
  const pending = work.triage(rows, "", "Attention");
  const groups = work.requestWorkspaces(pending, undefined, work.triage(rows, "", "Errors"), work.triage(rows, "", "Waiting"));
  for (const filter of ["Open", "Attention"]) {
    const lines = work.sessionLines(work.triage(rows, "", filter), filter, "", new Set());
    const before = [...lines];
    const { sections, remainder } = work.requestSections(lines, groups);
    assert.equal(sections.length, 4);
    for (const { group, items } of sections) {
      assert.equal(items.length, 4);
      assert.deepEqual(items, before.filter(item => item.request && item.row.workspaceId === group.workspaceId));
      assert.equal(group.errors, Number(group.workspaceId === "w2"));
      assert.equal(group.waiting, Number(group.workspaceId === "w3"));
    }
    assert.equal(sections.flatMap(section => section.items).find(item => item.row.id === "a15").parent.id, "lead");
    assert.deepEqual(remainder, before.filter(item => !item.request));
    assert.deepEqual(lines, before);
  }
});

test("workspace sections fall back wholesale outside bounds or with partial or conflicting identities", () => {
  function group(count, workspaces, patch = {}) {
    const rows = sessions("a", page(Array.from({ length: count }, (_, i) =>
      entry(`a${i}`, { workspaceId: `w${i % workspaces}`, pendingPermissions: [{ kind: "tool", id: "t" }] })))).rows;
    Object.assign(rows[0], patch);
    const pending = work.triage(rows, "", "Attention");
    return work.requestSections(pending, work.requestWorkspaces(pending));
  }
  assert.equal(group(6, 2).sections.length, 2);
  assert.equal(group(24, 6).sections.length, 6);
  for (const result of [group(5, 2), group(25, 4), group(6, 1), group(14, 7)]) assert.equal(result, undefined);
  for (const patch of [{ workspaceId: undefined }, { workspace: "Workspace unknown" }, { projectKey: "" },
    { workspace: "Different" }, { projectKey: "other" }, { project: "Project unknown" }]) {
    assert.equal(group(8, 2, patch), undefined);
  }
});

test("workspace review picks a confirmed blocked owner even in a small section and keeps Next on that host", () => {
  const rows = ["a", "b"].flatMap(host => sessions(host, page(Array.from({ length: 5 }, (_, i) =>
    entry(`a${i}`, { pendingPermissions: [{ kind: "tool", id: `p${i}` }] })))).rows);
  const hosts = new Map([["a", "East"], ["b", "West"]]);
  const pending = work.triage(rows, "", "Attention", hosts);
  const { sections } = work.requestSections(pending, work.requestWorkspaces(pending, hosts));
  const [east, west] = sections;
  const access = { scope: { hostId: "b", accountId: "me" }, current: () => true };
  const view = { rows, goals: access, current: access.current };
  const task = { owner: { workspaceId: "w", agentId: "a3" }, status: "blocked", taskId: "t",
    waitingOn: [], blockerPaths: [] };
  const room = { access, snapshot: { book: access.scope, goals: [{ tasks: [task] }] } };
  const step = row => books.pendingStep(room, view, row);
  assert.equal(work.workspaceReview(east.items, step), east.items[0]);
  const start = work.workspaceReview(west.items, step);
  assert.equal(start.row.id, "a3");
  assert.equal(start.row.serverId, "b");
  const picked = work.pickedRequest(start.row, start.key);
  assert.equal(picked.id, "p3");
  const after = rows.filter(row => row !== start.row);
  const scoped = work.triage(after, "", "Open", hosts, west.group);
  const follow = work.requestFollowUp({ ...start.row, pending: [], requests: 0 }, picked, scoped);
  assert.equal(follow.remaining, 4);
  assert.equal(follow.next.key, west.items[0].key);
  assert.equal(work.pendingElsewhere(after, west.group, "", hosts), 5);
  task.stale = true;
  assert.equal(work.workspaceReview(west.items, step).row.id, "a0");
});

test("workspace review chooses the largest confirmed block, then keeps list order for ties", () => {
  const items = ["first", "second", "third"].map(id => ({ row: { id } }));
  const blocked = held => ({ task: { status: "blocked" }, held });
  const steps = { first: blocked(1), second: blocked(4), third: blocked(4) };
  assert.equal(work.workspaceReview(items, row => steps[row.id]), items[1]);
  steps.first = { task: { status: "working" }, held: 7 };
  assert.equal(work.workspaceReview(items, row => steps[row.id]), items[1]);
});

test("only uniformly generic permissions share a heading; individual positions and turn times survive", () => {
  const generic = { kind: "tool", id: "p" };
  const { rows } = sessions("a", page([
    entry("multi", { pendingPermissions: [generic, { ...generic, id: "q" }],
      activeTurn: { startedAt: "2026-01-02T03:04:00Z" } }),
    entry("mixed", { workspaceId: "x", pendingPermissions: [generic,
      { kind: "tool", id: "edit", detail: { type: "edit" } }, { kind: "question", id: "ask" }] }),
    entry("specific", { workspaceId: "y", pendingPermissions: [{ kind: "plan", id: "plan" }] }),
  ]));
  const pending = work.triage(rows, "", "Attention");
  const { sections } = work.requestSections(pending, work.requestWorkspaces(pending));
  assert.deepEqual(sections.map(section => section.permissionsOnly), [true, false, false]);
  assert.deepEqual(sections[0].items.map(item => [item.request.label, item.position,
    work.turnTime(item.row, Date.parse("2026-01-02T03:06:00Z"))]),
  [["Review permission", 1, "Turn 2 min"], ["Review permission", 2, "Turn 2 min"]]);
});

test("the Running overlap note counts only pending rows included in that filter", () => {
  const pendingPermissions = [{ kind: "tool", id: "a" }, { kind: "tool", id: "b" }];
  const { rows } = sessions("a", page([
    entry("turn", { status: "running", pendingPermissions }), entry("idle", { pendingPermissions }),
    entry("worker", { status: "running", ...parent("turn"), pendingPermissions }),
    entry("other", { status: "running" }),
  ]));
  assert.equal(work.runningOverlap(work.triage(rows, "", "Running")), "Running includes 2 pending");
  assert.equal(work.runningOverlap(work.triage(rows, "other", "Running")), undefined);
  assert.equal(work.runningOverlap(work.triage(rows, "idle", "Running")), undefined);
});

test("start review uses the first displayed request unless a matching blocked owner is confirmed", () => {
  const entries = Array.from({ length: 8 }, (_, i) => entry(`a${i}`, {
    workspaceId: i < 2 ? "west" : "east", pendingPermissions: [{ kind: "tool", id: `p${i}` }],
  }));
  for (const [i, item] of entries.entries()) item.project.workspaceName = i < 2 ? "West" : "East";
  const { rows } = sessions("a", page(entries));
  const pending = work.triage(rows, "", "Attention");
  const groups = work.requestSections(work.triage(rows, "", "Open"), work.requestWorkspaces(pending));
  const before = [...pending];
  assert.equal(work.reviewStart(pending, groups).row.id, "a2", "East is the first displayed workspace");
  assert.equal(work.reviewStart(pending, undefined), pending[0], "flat list order");
  assert.equal(work.reviewStart(pending, groups, pending[7]), pending[7]);
  const east = work.triage(rows, "east", "Attention");
  assert.equal(work.reviewStart(east, undefined, pending[0]), east[0], "never leave the filtered queue");
  assert.equal(work.reviewStart(east.slice(1), undefined), undefined);
  assert.deepEqual(pending, before);
});

test("workspace guidance counts requests, keeps displayed ties and leaves linked starts and row order intact", () => {
  const hosts = new Map([["a", "West"], ["b", "East"]]);
  const rowsFor = (host, count) => sessions(host, page([entry("owner", {
    pendingPermissions: Array.from({ length: count }, (_, i) => ({ kind: "tool", id: `p${i}` })),
  })])).rows;
  for (const [west, east, expected] of [[5, 1, "a"], [3, 3, "b"], [12, 13, "b"]]) {
    const rows = [...rowsFor("a", west), ...rowsFor("b", east)];
    for (const filter of ["Open", "Attention"]) {
      const pending = work.triage(rows, "", filter, hosts);
      const order = pending.map(item => item.key);
      const groups = work.requestWorkspaces(pending, hosts);
      const guide = work.requestSections(pending, groups, "review");
      assert.equal(guide.fits, west + east <= 24, "display limits do not change guidance");
      assert.deepEqual(guide.sections.map(section => section.group.serverId), ["b", "a"]);
      assert.equal(guide.suggested.group.serverId, expected);
      assert.equal(guide.suggested.group.count, Math.max(west, east));
      const start = work.reviewStart(pending, guide);
      assert.equal(start, pending.find(item => item.row.serverId === expected));
      assert.equal(work.triage(rows, "", filter, hosts, guide.suggested.group).length, Math.max(west, east));
      const blocked = pending.find(item => item.row.serverId !== expected);
      assert.equal(work.reviewStart(pending, guide, blocked), blocked);
      assert.deepEqual(pending.map(item => item.key), order);
      assert.equal(work.requestSections(pending.slice(1), groups, "review"), undefined);
    }
  }
});

test("request provenance only combines a matching goal and parent and labels both roles", () => {
  assert.deepEqual(work.requestProvenance("Refunds", "Refunds"), { goal: "Parent and goal · Refunds" });
  assert.deepEqual(work.requestProvenance("Refunds", "Refunds v2"), { goal: "Refunds v2", parent: "For Refunds" });
  assert.deepEqual(work.requestProvenance("Refunds"), { parent: "For Refunds" });
  assert.deepEqual(work.requestProvenance(undefined, "Refunds"), { goal: "Refunds" });
});

test("rush shortcuts use the actual pending owner, not the parent, and keep the request key and order", () => {
  const pendingPermissions = [{ kind: "tool", id: "tool" }];
  const { rows } = sessions("a", page([entry("lead"),
    ...Array.from({ length: 178 }, (_, i) => entry(`a${i}`, i < 15 ? { pendingPermissions } : { status: "running" })),
    entry("worker", { ...parent("lead"), pendingPermissions })]));
  const access = { scope: { hostId: "a", accountId: "me" }, current: () => true };
  const view = { rows, goals: access, current: access.current };
  const views = new Map([["a", view]]);
  const task = (agentId, title, status = "blocked") => ({ owner: { workspaceId: "w", agentId }, title, status,
    taskId: title, waitingOn: [], blockerPaths: [] });
  const tasks = [task("lead", "Parent only"), task("worker", "Another assignment", "working")];
  const room = { access, snapshot: { book: access.scope, goals: [{ tasks }] } };
  for (const filter of ["Open", "Attention"]) {
    const list = work.triage(rows, "", filter).filter(item => item.request);
    const order = list.map(item => item.key);
    const item = list.find(item => item.row.id === "worker");
    assert.equal(list.length, 16);
    assert.equal(item.parent.id, "lead");
    assert.equal(books.pendingStep(room, view, item.row).task.title, "Another assignment");
    const accepted = { ...task("worker", "Previous work", "done"), review: { result: "accept" } };
    const planned = task("worker", "Later", "planned");
    tasks.unshift(accepted, planned);
    assert.equal(books.pendingStep(room, view, item.row).task.title, "Another assignment");
    const finished = { ...room, snapshot: { ...room.snapshot, goals: [{ tasks: [accepted] }] } };
    assert.equal(books.pendingStep(finished, view, item.row), undefined);
    tasks.splice(0, 2);
    assert.equal(books.rushRequest(room, views, list), undefined);
    const blocked = task("worker", "Choose rounding");
    tasks.push(blocked);
    const hit = books.rushRequest(room, views, list);
    assert.equal(hit.item, item);
    assert.equal(hit.task, blocked);
    assert.equal(hit.extra, 1);
    assert.equal(books.rushRequest(room, views, list.slice(-5)), undefined);
    assert.equal(books.rushRequest(room, views, list.filter(other => other !== item)), undefined);
    assert.deepEqual(list.map(item => item.key), order);
    blocked.stale = true;
    assert.equal(books.rushRequest(room, views, list), undefined);
    tasks.pop();
  }
});

test("only live requests need attention; their source retains separate error evidence without private payloads", () => {
  const { rows } = sessions("a", page([
    entry("worker", {
      background: true, status: "error", lastError: "private log",
      pendingPermissions: [
        { kind: "question", name: "ask", title: "Which table?", get input() { throw Error("not for display"); } },
        { kind: "tool", name: "Bash", description: "private command", detail: "private" },
      ],
    }),
    entry("tool", { pendingPermissions: [{ kind: "plan", name: "private args" }] }),
    entry("broken", { requiresAttention: true, attentionReason: "error" }),
    entry("archived", { archivedAt: "yesterday" }), entry("helper", { internal: true }),
  ]));
  assert.deepEqual(select(rows, "", "Attention").map(r => r.state), ["Question", "Permission"]);
  const worker = rows.find(r => r.id === "worker");
  assert.equal(worker.background, true);
  assert.match(worker.cause, /question/i);
  assert.doesNotMatch(worker.cause, /Which table/);
  assert.deepEqual(work.triage(rows, "Which table", "Attention"), []);
  assert.equal(worker.pending[0].label, "Answer question");
  assert.match(worker.cause, /permission/i);
  assert.match(worker.cause, /error/i);
  assert.doesNotMatch(JSON.stringify(rows), /private|Bash/);
});

test("display and search use structured signals, never request titles or diagnoses from logs", () => {
  const { rows } = sessions("a", page([
    entry("one", { status: "error", lastError: "provider unavailable: secret stack", pendingPermissions: [
      { kind: "question", id: "q", title: "Secret question?" },
      { kind: "tool", id: "t", title: "Secret command", detail: { type: "shell", command: "secret" } },
    ] }),
    entry("two", { status: "error", providerUnavailable: true, lastError: "private" }),
  ]));
  assert.deepEqual(rows.map(work.sessionSignal), ["Session error · Cause unknown", "Provider unavailable · Session error"]);
  assert.deepEqual(select(rows, "session error", "Errors"), rows);
  assert.deepEqual(rows[0].pending.map(r => r.label), ["Answer question", "Review shell command"]);
  for (const filter of filters) assert.deepEqual(select(rows, "secret", filter), []);
  assert.deepEqual(select(rows, "shell command", "Attention"), [rows[0]]);
  assert.deepEqual(select(rows, "provider unavailable", "Errors"), [rows[1]]);
});

test("no inferred delivery or elapsed time; raw waiting and background counts stay distinct", () => {
  const { rows } = sessions("a", page([
    entry("done", { attentionReason: "finished", requiresAttention: true }),
    entry("active", { status: "running", waitingOn: 2, activeTurn: { startedAt: "2026-01-02T04:00:00Z" } }),
    entry("wait", { waitingOn: 7, backgroundWork: { count: 2 } }),
    entry("legacy", { backgroundWork: { count: 3 } }),
    entry("zero", { waitingOn: 0, backgroundWork: { count: 2 } }),
    entry("closed", { status: "closed" }),
  ]));
  const get = id => rows.find(r => r.id === id);
  assert.equal(get("done").state, "Idle");
  assert.equal(get("closed").state, "Closed");
  assert.equal(get("active").state, "Running");
  assert.equal(elapsed(get("active").started, Date.parse("2026-01-02T04:05:00Z")), "5 min");
  assert.equal(elapsed(get("active").started, 0), null);
  assert.equal(elapsed(get("done").started, Date.now()), null);
  assert.deepEqual(select(rows, "", "Waiting").map(r => r.id), ["legacy", "wait"]);
  assert.equal(get("wait").waitingOn, 7);
  assert.equal(get("wait").backgroundCount, 2);
  assert.equal(get("legacy").waitingOn, undefined);
  assert.equal(get("zero").state, "Idle");
});

test("permission summaries use only the protocol category, and elapsed time labels the turn", () => {
  const tool = type => ({ kind: "tool", id: type, detail: { type,
    get command() { throw Error("not for display"); }, get filePath() { throw Error("not for display"); } },
    get input() { throw Error("not for display"); }, get name() { throw Error("not for display"); } });
  const pendingPermissions = [tool("shell"), tool("edit"), tool("private"), tool("constructor")];
  const { rows } = sessions("a", page([
    entry("active", { status: "running", activeTurn: { startedAt: "2026-01-02T04:00:00Z" }, pendingPermissions }),
    entry("no-start", { status: "running", pendingPermissions }),
    entry("paused", { activeTurn: { startedAt: "2026-01-02T03:45:00Z" }, pendingPermissions }),
  ]));
  assert.deepEqual(rows[0].pending.map(r => r.label), ["Review permission", "Review file edit", "Review permission", "Review shell command"]);
  const now = Date.parse("2026-01-02T04:05:00Z");
  assert.equal(work.turnTime(rows[0], now), "Turn 5 min");
  assert.equal(work.turnTime(rows[1], now), null);
  assert.equal(work.turnTime(rows[2], now), "Turn 20 min");
});

test("lineage only joins visible, unambiguous parents on this host and project", () => {
  const { rows, partial } = sessions("a", page([
    entry("root"), entry("child", parent("root")), entry("deep", parent("child", "a")),
    entry("local", parent("missing")), entry("remote", parent("root", "b")),
    entry("foreign", parent("root"), "other"),
    entry("x", parent("y")), entry("y", parent("x")), entry("self", parent("self")),
    entry("dup"), entry("dup"), entry("ambiguous", parent("dup")),
  ]));
  assert.equal(partial, true);
  assert.ok(!rows.some(r => r.id === "dup"));
  const get = id => rows.find(r => r.id === id);
  assert.equal(get("child").parentId, "root");
  assert.equal(get("deep").parentId, "child");
  for (const id of ["local", "remote", "foreign", "x", "y", "self", "ambiguous"]) {
    assert.ok(get(id).gap);
    assert.ok(!get(id).parentId);
  }
  assert.match(get("x").gap, /cycle/i);
});

test("an unknown project, missing parent ID or malformed page never gives complete coverage", () => {
  const orphan = entry("orphan", { labels: { "paseo.parent-server-id": "west" } });
  const unknown = { ...entry("other", parent("orphan")), project: null };
  assert.ok(sessions("a", page([orphan])).rows[0].gap);
  assert.equal(sessions("a", page([unknown])).partial, true);
  assert.equal(sessions("a", page([{ ...entry("single"), project: null }])).partial, true);
  assert.equal(sessions("a", { entries: [], pageInfo: {} }).partial, true);
});

test("coverage separates missing directory rows from uncertain project or parent links", async t => {
  const orphan = entry("orphan", parent("missing"));
  const linked = sessions("east", page([orphan]));
  assert.equal(linked.partial, true);
  assert.equal(linked.missing, false);
  assert.equal(linked.links, true);
  const truncated = sessions("east", page([entry("one")], true));
  assert.equal(truncated.missing, true);
  assert.equal(truncated.links, false);
  const h = fake();
  h.entries = [orphan, entry("duplicate"), entry("duplicate")];
  const { latest } = start(t, h);
  await flush();
  assert.equal(latest().missing, true);
  assert.equal(latest().links, true);
  assert.match(latest().message, /ID/);
  assert.match(latest().message, /link/i);
  assert.equal(directory.unavailable("offline").missing, true);
});

test("attention does not hide a running turn, including under the Running filter", () => {
  const { rows } = sessions("a", page([entry("worker", {
    status: "running", pendingPermissions: [{ kind: "question", name: "ask" }],
  })]));
  assert.equal(select(rows, "", "Running")[0]?.state, "Question");
  assert.equal(select(rows, "", "Attention")[0]?.status, "running");
});

test("a passive background item is not a pending wait when runningCount is zero", () => {
  const { rows } = sessions("a", page([entry("passive", { backgroundWork: { count: 2, runningCount: 0 } })]));
  assert.equal(rows[0].state, "Idle");
  assert.equal(rows[0].backgroundCount, 2);
});

test("waits take precedence over closed and starting, not requests or a running turn", () => {
  const { rows } = sessions("a", page([
    entry("closed", { status: "closed", waitingOn: 2 }),
    entry("starting", { status: "initializing", backgroundWork: { count: 2, runningCount: 1 } }),
    entry("asking", { status: "closed", waitingOn: 1, pendingPermissions: [{ kind: "question" }] }),
    entry("busy", { status: "running", waitingOn: 1 }),
  ]));
  assert.deepEqual(select(rows, "", "Waiting").map(r => r.id), ["closed", "starting"]);
  assert.deepEqual(rows.map(r => r.state), ["Waiting", "Waiting", "Question", "Running"]);
});

test("Open shows active work and live requests, not idle, closed or stale attention", () => {
  const { rows } = sessions("a", page([
    entry("closed", { status: "closed" }),
    entry("asked", { status: "closed", pendingPermissions: [{ kind: "question" }] }),
    entry("approval", { status: "closed", attentionReason: "permission" }),
    entry("waiting", { status: "closed", waitingOn: 1 }),
    entry("idle"),
    entry("starting", { status: "initializing" }),
    entry("busy", { status: "running" }),
    entry("wait", { waitingOn: 1 }),
  ]));
  assert.deepEqual(select(rows, "", filters[0]).map(r => r.id), ["asked", "busy", "starting", "wait"]);
  assert.ok(filters.includes("All"));
  assert.deepEqual(select(rows, "closed", "All").map(r => r.id), ["approval", "closed"]);
});

test("a running session with an unavailable provider stays in Open, Running and Errors", () => {
  const { rows } = sessions("a", page([entry("active", { status: "running", providerUnavailable: true })]));
  for (const filter of ["Open", "Running", "Errors"]) assert.deepEqual(select(rows, "", filter), rows, filter);
  assert.equal(rows[0].state, "Error");
  assert.equal(rows[0].cause, "Provider unavailable");
});

test("generic question summaries and compact chat status use only the current directory snapshot", () => {
  const { rows } = sessions("a", page([
    entry("question", { pendingPermissions: [{ kind: "question", title: " Question ",
      get input() { throw Error("not for display"); } }] }),
    entry("permission", { pendingPermissions: [{ kind: "tool" }] }),
    entry("continued", { status: "running" }),
  ]));
  assert.equal(rows[0].pending[0].prompt, "Choose an answer");
  assert.equal(work.requestStatus(rows[0]), "Question pending");
  assert.equal(work.requestStatus({ ...rows[0], requests: 3 }), "3 pending requests");
  assert.equal(work.requestStatus(rows[1]), "Permission pending");
  assert.equal(work.requestStatus(rows[2]), "No pending requests here · Running");
  assert.equal(work.requestStatus(rows[0], true), "Scroll before answering");
  assert.equal(work.requestStatus(rows[1], true), "Permission pending");
  assert.equal(work.requestStatus(rows[2], true), "No pending requests here · Running");
});

test("acknowledged errors keep their lifecycle label without displacing work or requests", () => {
  const { rows } = sessions("a", page([
    entry("seen", { status: "error", attentionReason: "error", requiresAttention: false }),
    entry("request", { attentionReason: "permission", requiresAttention: false }),
    entry("legacy", { status: "error" }),
    entry("first", { status: "running", requiresAttention: true, attentionReason: "error", lastError: "stale" }),
    entry("second", { status: "running" }),
  ]));
  assert.equal(rows[0].state, "Error");
  assert.equal(rows[1].state, "Idle");
  assert.equal(rows[3].state, "Running");
  assert.deepEqual(select(rows, "", "Attention"), []);
  assert.deepEqual(select(rows, "", "Errors").map(r => r.id), ["legacy", "seen"]);
  assert.deepEqual(select(rows, "", "All").map(r => r.id), ["first", "second", "request", "legacy", "seen"]);
});

test("background failures stay available to owners, not in ordinary lists or attention", () => {
  const { rows } = sessions("a", page([
    entry("busy", { status: "running" }),
    entry("helper", { background: true, status: "error", requiresAttention: false, attentionReason: null }),
    entry("seen", { status: "error", requiresAttention: false, attentionReason: null }),
  ]));
  assert.deepEqual(select(rows, "", "Attention"), []);
  assert.deepEqual(select(rows, "", "All").map(r => r.id), ["busy", "seen"]);
  assert.equal(rows.find(r => r.id === "helper")?.state, "Error");
});

test("a missing or invalid parent never promotes a worker, regardless of filter or activity", () => {
  const { rows } = sessions("a", page([
    entry("root", { status: "running" }),
    entry("child", { ...parent("root"), status: "running" }),
    entry("lost", { ...parent("gone"), waitingOn: 1 }),
    entry("cycle", parent("cycle")), entry("foreign", parent("root", "elsewhere")),
    entry("gap", { labels: { "paseo.parent-server-id": "west" } }),
    entry("helper", { background: true, status: "running" }),
  ]));
  assert.equal(rows.length, 7);
  for (const filter of filters) assert.ok(select(rows, "", filter).every(r => r.id === "root"), filter);
});

test("each worker request opens its own source under the visible root or without a false parent", () => {
  const ask = { kind: "question", title: "Which table?" };
  const entries = [entry("root"), entry("middle", parent("root")),
    entry("worker", { ...parent("middle"), background: true, pendingPermissions: [
      { ...ask, id: "q2" }, { ...ask, id: "q1" }, { id: "p", kind: "tool", name: "secret" },
    ] }),
    entry("orphan", { ...parent("root", "b"), pendingPermissions: [{ ...ask, id: "q1" }] })];
  const { rows } = sessions("a", page(entries));
  const items = work.triage(rows, "", "Open");
  assert.equal(new Set(items.map(item => item.key)).size, 4);
  assert.deepEqual(items.map(item => [item.row.id, item.parent?.id, item.request.kind]), [
    ["orphan", undefined, "Question"], ["worker", "root", "Permission"],
    ["worker", "root", "Question"], ["worker", "root", "Question"],
  ]);
  assert.equal(work.triage(rows, "Work root", "Attention").length, 3);
  assert.equal(work.triage(rows, "", "All").filter(item => !item.request).length, 1);
  assert.doesNotMatch(JSON.stringify(items), /secret/);
});

test("updatedAt churn and incoming order cannot rearrange a list", () => {
  const entries = ["third", "first", "second"].map(id => entry(id, { status: "running" }));
  const before = select(sessions("a", page(entries)).rows, "", "Open").map(r => r.id);
  entries[0].agent.updatedAt = "2026-02-01T04:05:00Z";
  assert.deepEqual(select(sessions("a", page(entries.reverse())).rows, "", "Open").map(r => r.id), before);
});

test("Open keeps one lead per host and project across running, waiting and starting transitions", () => {
  const active = [{ status: "running" }, { waitingOn: 1 }, { status: "initializing" }];
  for (const state of active) {
    const east = sessions("east", page([
      entry("d", { status: "running" }, "other"), entry("a", state),
      entry("b", { status: "running" }), entry("c", { waitingOn: 1 }),
      entry("prompt", { pendingPermissions: [{ kind: "tool" }] }),
    ])).rows;
    const west = sessions("west", page([entry("e", { status: "initializing" })])).rows;
    assert.deepEqual(work.triage([...west, ...east], "", "Open").map(item => item.row.id),
      ["prompt", "a", "d", "e", "b", "c"]);
  }
});

test("Open previews workspaces without hiding requests, their owners or waiting work", () => {
  const batch = (prefix, size, workspaceId = "w", project = "p") =>
    Array.from({ length: size }, (_, i) => entry(`${prefix}${i}`, { status: "running", workspaceId }, project));
  const east = [...batch("a", 39), ...batch("b", 20, "other"), ...batch("c", 20, "w", "other"),
    entry("z", { waitingOn: 1, title: "Reconcile transactions" }),
    entry("helper", { ...parent("a0"), pendingPermissions: [{ id: "p", kind: "tool" }, { id: "q", kind: "question" }] })];
  const west = sessions("west", page(batch("a", 19))).rows;
  const items = () => work.triage([...west, ...sessions("east", page(east)).rows], "", "Open");
  const preview = (expanded = new Set()) => work.sessionLines(items(), "Open", "", expanded);
  const before = preview();
  assert.deepEqual(before.slice(0, 2).map(item => [item.row.id, item.parent.id, item.request.kind]),
    [["helper", "a0", "Permission"], ["helper", "a0", "Question"]]);
  const groups = before.filter(line => line.summary);
  // First lead per host and project, then another workspace in that same project.
  assert.deepEqual(groups.map(line => [line.row.id, line.count]), [["a0", 40], ["c0", 20], ["a0", 19], ["b0", 20]]);
  assert.equal(groups[0].toggle, "Show 38 more");
  assert.equal(groups[1].summary, "20 running");
  assert.match(groups[0].summary, /waiting.*Reconcile transactions/i);
  assert.deepEqual(before.slice(3, 5).map(line => line.row.id), ["a0", "a1"]);
  assert.equal(before.length, 2 + 4 * 3);
  assert.equal(new Set(before.map(line => line.key)).size, before.length);
  const expanded = preview(new Set([groups[0].key]));
  assert.equal(expanded.length, before.length + 38);
  assert.equal(expanded[2].expanded, true);
  assert.equal(expanded[2].toggle, "Show fewer");
  assert.equal(expanded[42].row.title, "Reconcile transactions");
  assert.deepEqual([...work.collapseHost(new Set(groups.map(g => g.key)), "east")], [groups[2].key]);
  assert.deepEqual(preview(), before);
  east.reverse();
  Object.assign(east.find(item => item.agent.id === "a0").agent, { status: "idle", waitingOn: 1 });
  assert.match(preview()[2].summary, /2 waiting.*Reconcile transactions/i);
  Object.assign(east.find(item => item.agent.id === "z").agent, { status: "running", updatedAt: "later" });
  assert.deepEqual(preview().map(line => line.key), before.map(line => line.key));
  assert.match(preview()[2].summary, /waiting.*Work a0/i);
});

test("search, individual filters and small Open lists keep every matching title in order", () => {
  const { rows } = sessions("a", page(Array.from({ length: 20 }, (_, i) => entry(`${i}`, { status: "running" }))));
  for (const [filter, query, size] of [["Open", "Work", 20], ["Running", "", 20], ["All", "", 20], ["Open", "", 7]]) {
    const items = work.triage(rows.slice(0, size), query, filter);
    assert.equal(items.length, size);
    assert.deepEqual(work.sessionLines(items, filter, query, new Set()), items);
  }
});

test("watch lifts only unlisted top-level waits and errors, never a request, worker or duplicate row", () => {
  const { rows } = sessions("a", page([
    entry("a", { waitingOn: 1 }), entry("b", { status: "running", providerUnavailable: true }),
    ...Array.from({ length: 95 }, (_, i) => entry(`c${i}`, { status: "running" })),
    entry("d", { waitingOn: 3, backgroundWork: { count: 8 } }),
    entry("e", { backgroundWork: { runningCount: 2, count: 6 } }),
    entry("f", { backgroundWork: { count: 1 } }),
    entry("g", { status: "error", lastError: "private details" }),
    entry("h", { providerUnavailable: true }), entry("i", { background: true, status: "error" }),
    entry("j", { ...parent("missing"), waitingOn: 10 }),
    entry("k", { status: "error", pendingPermissions: [{ kind: "tool", id: "p" }] }),
  ]));
  const watch = expanded => work.sessionWatch(work.sessionLines(work.triage(rows, "", "Open"), "Open", "", expanded),
    work.triage(rows, "", "Errors"), work.triage(rows, "", "Waiting"));
  const { errors, waiting } = watch(new Set());
  assert.deepEqual(errors.map(row => row.id), ["g", "h"]);
  assert.deepEqual(errors.map(work.sessionSignal), ["Session error · Cause unknown", "Provider unavailable"]);
  assert.deepEqual(waiting.map(row => row.id), ["d", "e", "f"]);
  assert.deepEqual(waiting.map(work.sessionSignal), ["Waiting on 3 items", "2 running in background", "1 background item"]);
  const group = work.sessionLines(work.triage(rows, "", "Open"), "Open", "", new Set()).find(line => line.summary);
  assert.deepEqual(watch(new Set([group.key])).waiting, []);
  assert.deepEqual(watch(new Set([group.key])).errors, errors);
});

test("a closed wait can be outside Open even without collapsed groups", () => {
  const { rows } = sessions("east", page([entry("closed", { status: "closed", waitingOn: 2 })]));
  const lines = work.sessionLines(work.triage(rows, "", "Open"), "Open", "", new Set());
  assert.deepEqual(lines, []);
  const watch = work.sessionWatch(lines, [], work.triage(rows, "", "Waiting"));
  assert.deepEqual(watch.waiting.map(work.sessionSignal), ["Closed · Waiting on 2 items"]);
});

test("busy request shortcuts count decisions, not sessions, and keep exact host and workspace scopes", () => {
  const pendingPermissions = [{ kind: "tool", id: "p" }];
  const east = sessions("east", page([
    entry("parent", { workspaceId: "other" }),
    entry("worker", { ...parent("parent"), pendingPermissions: [...pendingPermissions, { kind: "question", id: "q" }] }),
    entry("next", { pendingPermissions }), entry("running", { status: "running" }),
    entry("other", { workspaceId: "other", pendingPermissions }),
    entry("unscoped", { workspaceId: undefined, pendingPermissions }),
  ])).rows;
  const west = sessions("west", page([entry("next", { pendingPermissions })])).rows;
  const rows = [...west, ...east];
  const attention = work.triage(rows, "", "Attention");
  assert.equal(attention.length, 6);
  assert.deepEqual(work.requestWorkspaces(attention.slice(0, 5)), []);
  const groups = work.requestWorkspaces(attention);
  assert.equal(groups.length, 3);
  const scope = groups.find(group => group.serverId === "east" && group.workspaceId === "w");
  assert.equal(scope.count, 3);
  assert.equal(new Set(groups.map(group => group.label)).size, 3, "identical display names are distinguishable");
  assert.ok(groups.every(group => group.label.startsWith("Receipts · Ledger")));
  const scoped = (filter, query = "", input = rows) => work.triage(input, query, filter, undefined, scope);
  assert.deepEqual(scoped("Open").map(item => item.row.id), ["worker", "worker", "next", "running"]);
  assert.deepEqual(scoped("Running").map(item => item.row.id), ["running"]);
  assert.deepEqual(scoped("Attention", "Work parent").map(item => item.parent.id), ["parent", "parent"]);
  assert.deepEqual(scoped("Attention", "other"), []);
  const item = scoped("Attention")[0];
  const picked = work.pickedRequest(item.row, item.key);
  const cleared = { ...item.row, requests: 0, pending: [] };
  assert.equal(work.requestFollowUp(cleared, picked, scoped("Attention")).next.row.serverId, "east");
  assert.deepEqual(scoped("Attention", "", west), [], "vanished scope never broadens to another host");
  assert.equal(work.pendingElsewhere(rows, scope, ""), 3);
  assert.equal(work.pendingElsewhere(rows, scope, "Work next"), 1);
  assert.equal(work.pendingElsewhere(rows, scope, "Work parent"), 0);
  assert.equal(work.openSummary(1), "1 open session without requests");
  assert.equal(work.openSummary(0), "0 open sessions without requests");
  assert.equal(work.requestFollowUp(cleared, picked, scoped("Attention", "", west)).next, undefined);
  assert.deepEqual(work.triage(rows, "", "Attention", undefined, undefined), attention, "reset includes unknown workspaces");
});

test("busy workspace cues count matching errors and waits once per visible session on the same host", () => {
  const pendingPermissions = [{ id: "p", kind: "tool", description: "private command" }];
  const rows = [
    ...sessions("east", page([
      ...Array.from({ length: 100 }, (_, i) => entry(`a${i}`, { status: "running" })),
      entry("review", { status: "error", pendingPermissions: [...pendingPermissions, { id: "q", kind: "question" }] }),
      entry("recover", { status: "error", lastError: "private log", title: "Recover trial renewals" }),
      entry("wait", { waitingOn: 3 }), entry("worker", { background: true, status: "error" }),
      entry("child", { ...parent("review"), waitingOn: 2 }),
      entry("different", { workspaceId: "other", pendingPermissions }),
      entry("elsewhere", { workspaceId: "other", status: "error" }),
    ])).rows,
    ...sessions("west", page([
      ...Array.from({ length: 3 }, (_, i) => entry(`request${i}`, { pendingPermissions })),
      entry("wait", { waitingOn: 1 }),
    ])).rows,
  ];
  const hosts = new Map([["east", "East"], ["west", "West"]]);
  const list = (filter, query = "", scope = undefined) => work.triage(rows, query, filter, hosts, scope);
  const groups = (query = "") => work.requestWorkspaces(list("Attention", query), hosts,
    list("Errors", query), list("Waiting", query));
  const shortcuts = groups();
  const counts = groups => groups.map(g => [g.serverId, g.workspaceId, g.count, g.errors, g.waiting]);
  assert.deepEqual(counts(shortcuts), [["east", "other", 1, 1, 0], ["east", "w", 2, 2, 1], ["west", "w", 3, 0, 1]]);
  assert.ok(shortcuts.every(g => g.label.includes(hosts.get(g.serverId))));
  assert.doesNotMatch(JSON.stringify(shortcuts), /private|recover|elsewhere/i);
  assert.deepEqual(counts(groups("Work")), [["east", "other", 1, 1, 0], ["east", "w", 2, 1, 1], ["west", "w", 3, 0, 1]]);
  assert.deepEqual(groups("East"), [], "fewer than six matching requests");
  const scope = shortcuts.find(g => g.serverId === "east" && g.workspaceId === "w");
  const scoped = filter => list(filter, "", scope);
  const watch = work.sessionWatch(work.sessionLines(scoped("Open"), "Open", "", new Set()),
    scoped("Errors"), scoped("Waiting"));
  assert.deepEqual(watch.errors.map(row => row.title), ["Recover trial renewals"]);
  assert.deepEqual(watch.waiting.map(row => row.title), ["Work wait"]);
  assert.deepEqual(scoped("Errors").map(item => item.row.id), ["review", "review", "recover"]);
});

test("elsewhere counts qualify search matches and partial pages, including zero", () => {
  assert.equal(work.elsewhereSummary(2, " ", false), "2 pending elsewhere");
  assert.equal(work.elsewhereSummary(1, "refund", false), "1 matching request elsewhere");
  assert.equal(work.elsewhereSummary(0, "refund", true), "0 matching requests elsewhere · partial pages");
  assert.equal(work.elsewhereSummary(0, "", true), "0 pending elsewhere · partial pages");
});

test("finishing a scoped review offers the list, not Next, and accounts for local errors", () => {
  const pendingPermissions = [{ kind: "tool", id: "p" }];
  const scope = { serverId: "east", workspaceId: "w" };
  const [owner] = sessions("east", page([entry("owner", { pendingPermissions })])).rows;
  const picked = work.pickedRequest(owner, work.triage([owner], "", "Open")[0].key);
  const [cleared, error] = sessions("east", page([entry("owner"), entry("failed", { status: "error" })])).rows;
  const elsewhere = sessions("west", page([entry("owner", { pendingPermissions: [
    ...pendingPermissions, { kind: "question", id: "q" },
  ] }), entry("failed", { status: "error" })])).rows;
  const rows = [cleared, error, ...elsewhere];
  const count = work.pendingElsewhere(rows, scope, "");
  const errors = work.triage(rows, "", "Errors", undefined, scope).length;
  for (const filter of ["Open", "Attention"]) {
    const list = work.triage(rows, "", filter, undefined, scope);
    const follow = work.requestFollowUp(cleared, picked, list);
    assert.equal(follow.next, undefined);
    const finish = (patch = {}) => work.reviewFinish(follow, { filter, query: "", count, errors, missing: false, ...patch });
    assert.deepEqual(finish(), { label: "Show other workspaces · 2 pending", errors: 1 });
    assert.equal(finish({ missing: true }).label, "Show other workspaces · 2 pending · partial pages");
    assert.deepEqual(finish({ count: 0 }), { label: undefined, errors: 1 });
    for (const patch of [{ filter: "Running" }, { filter: "All" }, { query: "owner" }, { count: undefined }]) {
      assert.equal(finish(patch), undefined);
    }
    const options = { filter, query: "", count, errors, missing: false };
    assert.equal(work.reviewFinish(undefined, options), undefined);
    assert.equal(work.reviewFinish({ ...follow, here: 1 }, options), undefined);
    assert.equal(work.reviewFinish({ ...follow, remaining: 1 }, options), undefined);
  }
});

test("follow-up compares the selected request with the live session, then uses only other matching sessions", () => {
  const question = { id: "q", kind: "question", title: "Which table?" };
  const permission = { id: "p", kind: "tool" };
  const update = pendingPermissions => sessions("east", page([entry("one", { pendingPermissions })])).rows[0];
  const initial = update([question, permission]);
  const selected = work.triage([initial], "", "Attention").find(item => item.request.kind === "Question");
  const picked = work.pickedRequest(initial, selected.key);
  const west = sessions("west", page([entry("one", { background: true, pendingPermissions: [question, permission] })])).rows;
  const remaining = update([permission]);
  const queue = work.triage([remaining, ...west], "", "Attention");
  assert.equal(work.requestFollowUp(update([permission, question]), picked, []), undefined, "filter change isn't clearance");
  assert.equal(work.requestFollowUp(west[0], picked, queue), undefined, "same agent ID on another host");
  assert.equal(work.requestFollowUp(remaining, undefined, queue), undefined);
  assert.equal(work.requestFollowUp(remaining, picked, queue).next, queue.find(item => item.row === west[0]));
  assert.equal(work.requestFollowUp(remaining, picked, queue).here, 1);
  assert.equal(work.requestFollowUp(remaining, picked, queue).remaining, 3, "count requests, not sessions");
  assert.equal(work.requestFollowUp(update([]), picked, queue).here, 0);
  const filtered = work.triage([remaining, ...west], "east", "Attention", new Map([["east", "East"]]));
  assert.equal(work.requestFollowUp(remaining, picked, filtered).next, undefined);
  assert.equal(work.requestFollowUp(remaining, picked, filtered).remaining, 1, "only matching requests");
  const open = work.triage([update([]), ...west, ...sessions("east", page([entry("run", { status: "running" })])).rows], "", "Open");
  assert.equal(work.requestFollowUp(update([]), picked, open).remaining, 2, "ignore regular session rows");
  assert.equal(work.pickedRequest(initial, initial.key), undefined);
  const duplicate = update([question, question]);
  const second = work.pickedRequest(duplicate, work.triage([duplicate], "", "Open")[1].key);
  assert.equal(work.requestFollowUp(update([question]), second, queue), undefined, "ambiguous duplicate ID");
});

test("a busy project cannot push other active projects or waits below all of its sessions", () => {
  const { rows } = sessions("a", page([
    ...Array.from({ length: 95 }, (_, i) => entry(`a${i}`, { status: "running" })),
    entry("z", { status: "running" }, "other"),
    entry("slow", { waitingOn: 1 }),
    entry("approval", { pendingPermissions: [{ kind: "tool", name: "Read" }] }),
  ]));
  const ordered = select(rows, "", "All");
  assert.deepEqual(ordered.slice(0, 4).map(r => r.id), ["approval", "a0", "z", "slow"]);
  assert.equal(new Set(ordered).size, rows.length);
});

test("bounded coverage, filtering and ordering are stable across large overlapping host lists", () => {
  const entries = Array.from({ length: 200 }, (_, i) => entry(String(i), { status: "running" }));
  const a = sessions("a", page(entries, true));
  const b = sessions("b", page([entry("123"), entry("hidden", { background: true })]));
  assert.equal(a.partial, true);
  assert.equal(b.partial, false);
  const rows = [...a.rows, ...b.rows];
  assert.equal(select(rows, "ledger", "All").length, 201);
  assert.equal(select(rows, "West", "All", new Map([["b", "West"]])).length, 1);
  assert.equal(select(rows, "RECEIPTS", "Running").length, 200);
  assert.deepEqual(select(rows, "work 123", "All").map(r => r.serverId), ["a", "b"]);
  assert.deepEqual(select(rows, "", "All"), select(rows.reverse(), "", "All"));
  assert.deepEqual(select(rows, "missing", "All"), []);
});

function fake() {
  const closed = Promise.withResolvers<void>();
  const host = {
    account: { id: "reader", permissions: ["workspace.read"] },
    entries: [entry("one")],
    queries: [],
    observer: null,
    releases: 0,
    unsubscribed: 0,
    subscription: {
      subscriptionId: "sub",
      closed: closed.promise,
      subscribe(observer) {
        host.observer = observer;
        observer.snapshot({ subscriptionId: "sub" });
        return () => host.unsubscribed++;
      },
      async release() { host.releases++; closed.resolve(); },
    },
    api: {
      access: { async status() { return { currentAccount: host.account }; } },
      agents: {
        async list(query) {
          host.queries.push(query);
          return {
            ...page(host.entries), ...(query.subscribe ? { subscription: host.subscription } : {}),
          };
        },
      },
    },
  };
  return host;
}

function start(t, host) {
  const views = [];
  const source = { api: host.api };
  const watcher = observeHost("east", id => {
    assert.equal(id, "east");
    if (!source.api) throw Error("disconnected");
    return source.api;
  }, view => views.push(view));
  t.after(watcher.stop);
  return { watcher, source, latest: () => views.at(-1), views };
}

test("distinguish non-owner, temporary access failure and a confirmed change of grants", async t => {
  const h = fake();
  const { latest, watcher } = start(t, h);
  await flush();
  assert.match(latest().goalReason, /daemon.manage/);
  h.account = { id: "reader", service: false, permissions: ["workspace.read", "daemon.manage", "workspace.write"] };
  watcher.refresh();
  await flush();
  assert.equal(latest().revoked, true);
  const next = fake();
  next.account = h.account;
  const owner = start(t, next);
  await flush();
  const identity = owner.latest().goals.identity;
  assert.ok(identity);
  for (const [permissions, same] of [[h.account.permissions.toReversed(), true],
    [[...h.account.permissions, "another.permission"], false]]) {
    const replacement = fake();
    replacement.account = { ...h.account, permissions };
    const fresh = start(t, replacement);
    await flush();
    assert.equal(fresh.latest().goals.identity === identity, same);
  }
  next.api.access.status = async () => { throw Error(); };
  owner.watcher.refresh();
  await flush();
  assert.equal(owner.latest().goalReason, undefined);
  assert.ok(!owner.latest().revoked);
});

test("observe active background agents and reconcile even when updates contradict the directory", async t => {
  const h = fake();
  const { latest, watcher } = start(t, h);
  await flush();
  const query = h.queries[0];
  assert.deepEqual(query.subscribe, {});
  const priority = [{ key: "status_priority", direction: "asc" }, { key: "created_at", direction: "desc" }];
  for (const request of h.queries) assert.deepEqual(request.sort, priority);
  assert.equal(query.scope, "active");
  assert.equal(query.includeBackground, true);
  const { page: requestedPage } = query;
  assert.equal(requestedPage.limit, 200);
  assert.equal(latest().rows[0].id, "one");
  h.entries = [entry("two", { background: true, status: "error" })];
  h.observer.update({ type: "agent_update", payload: { kind: "upsert", agent: entry("stale").agent } });
  await flush();
  assert.deepEqual(latest().rows.map(r => r.id), ["two"]);
  assert.equal(h.queries.filter(q => q.subscribe).length, 1);
  watcher.stop();
  assert.equal(h.releases, 1);
  assert.equal(h.unsubscribed, 1);
});

test("reconcile changes received while a read is in flight, then release on closure", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const h = fake();
  const { latest, watcher } = start(t, h);
  await flush();
  const gate = Promise.withResolvers<void>();
  const list = h.api.agents.list;
  h.api.agents.list = async q => {
    const snapshot = await list(q);
    await gate.promise;
    return snapshot;
  };
  watcher.refresh();
  await flush();
  h.entries = [entry("next")];
  for (let i = 0; i < 50; i++) h.observer.update({ type: "agent_update" });
  gate.resolve();
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(latest().rows.map(r => r.id), ["next"]);
  assert.equal(h.queries.length, 4);
  await h.subscription.release();
  await flush();
  assert.deepEqual(latest().rows, []);
});

test("spaced events get one read per second with a trailing refresh and a manual override", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const h = fake();
  const { latest, watcher } = start(t, h);
  await flush();
  const initial = h.queries.length;
  for (let i = 0; i < 10; i++) {
    h.entries = [entry(String(i))];
    h.observer.update({ type: "agent_update" });
    await flush();
    t.mock.timers.tick(90);
  }
  assert.equal(h.queries.length, initial + 1);
  t.mock.timers.tick(100);
  await flush();
  assert.equal(h.queries.length, initial + 2);
  assert.equal(latest().rows[0].id, "9");
  h.entries = [entry("manual")];
  h.observer.update({ type: "agent_update" });
  watcher.refresh();
  await flush();
  assert.equal(latest().rows[0].id, "manual");
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(h.queries.length, initial + 3);
  watcher.stop();
});

test("no list without workspace.read; revocation, disconnection and client replacement invalidate views", async t => {
  const h = fake();
  h.account.permissions = [];
  const { latest, watcher, source } = start(t, h);
  await flush();
  assert.equal(h.queries.length, 0);
  assert.equal(latest().message, "Missing workspace.read permission");
  assert.deepEqual(latest().rows, []);
  h.account.permissions = ["workspace.read"];
  watcher.refresh();
  await flush();
  const allowed = latest();
  assert.equal(allowed.current(), true);
  h.account.permissions = [];
  watcher.refresh();
  await flush();
  assert.deepEqual(latest().rows, []);
  assert.equal(allowed.current(), false);
  assert.equal(latest().message, "Missing workspace.read permission");
  assert.equal(h.releases, 1);
  source.api = fake().api;
  watcher.refresh();
  await flush();
  const second = latest();
  assert.equal(second.rows.length, 1);
  source.api = fake().api;
  assert.equal(second.current(), false);
  source.api = null;
  watcher.refresh();
  await flush();
  assert.deepEqual(latest().rows, []);
});

test("subscription failure clears data; late results after unmount are released and never displayed", async t => {
  const h = fake();
  const { latest } = start(t, h);
  await flush();
  h.observer.error(Error("private failure"));
  assert.deepEqual(latest().rows, []);
  assert.equal(latest().message, "Could not read host");
  assert.doesNotMatch(JSON.stringify(latest()), /private/);
  assert.equal(h.releases, 1);
  const slow = fake();
  const gate = Promise.withResolvers<void>();
  const list = slow.api.agents.list;
  slow.api.agents.list = async query => { await gate.promise; return list(query); };
  const { watcher, views } = start(t, slow);
  await flush();
  watcher.stop();
  gate.resolve();
  await flush();
  assert.ok(views.every(v => !v.rows.length));
  assert.equal(slow.releases, 1);
});

test("a reconnect snapshot clears the old caller and ignores old events even if the API is reused", async t => {
  const h = fake();
  const { latest, views } = start(t, h);
  await flush();
  const old = latest();
  const observer = h.observer;
  const replacement = fake();
  h.account.id = "new";
  h.entries = [entry("one", { title: "Replacement" })];
  h.subscription = replacement.subscription;
  observer.snapshot({ subscriptionId: "next" });
  assert.deepEqual(latest().rows, []);
  await flush();
  assert.equal(latest().rows[0].title, "Replacement");
  assert.notEqual(latest().scope, old.scope);
  assert.equal(old.current(), false);
  const n = views.length;
  observer.error(Error("late"));
  observer.update({ type: "agent_update" });
  observer.snapshot({ subscriptionId: "late" });
  await flush();
  assert.equal(views.length, n);
});

test("a lost client during reconciliation cannot republish its page over the replacement", async t => {
  const h = fake();
  const { watcher, latest, source } = start(t, h);
  await flush();
  const gate = Promise.withResolvers<void>();
  const list = h.api.agents.list;
  h.api.agents.list = async q => { await gate.promise; return list(q); };
  watcher.refresh();
  await flush();
  const replacement = fake();
  replacement.entries = [entry("new")];
  source.api = replacement.api;
  watcher.refresh();
  assert.deepEqual(latest().rows, []);
  await flush();
  gate.resolve();
  await flush();
  assert.deepEqual(latest().rows.map(r => r.id), ["new"]);
  assert.equal(h.releases, 1);
});

test("native chat checks the current visible target and remounts across accounts, never on a mismatched host", async t => {
  const h = fake();
  const { latest, watcher } = start(t, h);
  await flush();
  const first = latest();
  const row = first.rows[0];
  assert.equal(await directory.checkedChat("west", first, row), undefined);
  const target = await directory.checkedChat("east", first, row);
  assert.equal(target.hostId, "east");
  assert.equal(target.agentId, "one");
  watcher.refresh();
  await flush();
  assert.deepEqual(await directory.checkedChat("east", latest(), latest().rows[0]), target);
  h.account.id = "replacement";
  assert.equal(await directory.checkedChat("east", first, row), undefined);
  const replacement = fake();
  h.subscription = replacement.subscription;
  watcher.refresh();
  await flush();
  const next = await directory.checkedChat("east", latest(), latest().rows[0]);
  assert.notEqual(next.key, target.key);
  assert.equal(await directory.checkedChat("east", latest(), row), undefined);
});

const question = { kind: "question", id: "q", title: "Repair search?" };
const form = { header: "Scope", question: "Rebuild every region?", options: [
  { label: "Missing products", description: "Reopen in minutes." },
  { label: "All regions", description: "Rebuild the entire index and keep search offline for an hour." },
] };

test("compact chat keeps a scroll cue for readable, ambiguous and follow-up questions", () => {
  const row = (...pendingPermissions) => sessions("east", page([entry("one", { pendingPermissions })])).rows[0];
  const single = row(question);
  const picked = work.pickedRequest(single, work.triage([single], "", "Open")[0].key);
  assert.ok(selectedQuestion(single, picked));
  assert.equal(work.requestStatus(single, true), "Scroll before answering");
  const duplicate = row(question, question);
  assert.equal(selectedQuestion(duplicate, picked), undefined);
  assert.equal(work.requestStatus(duplicate, true), "2 pending · Scroll to review");
  const next = row({ ...question, id: "another" });
  const follow = work.requestFollowUp(next, picked, []);
  assert.equal(work.requestStatus(next, true, follow), "Question cleared · 1 left · Scroll to review");
  assert.equal(work.requestStatus(next, false, follow), "Selected question no longer pending · 1 still pending here");
});

test("reader eligibility follows one selected card, never a replacement or a formerly ambiguous pick", () => {
  const row = (...pendingPermissions) => sessions("east", page([entry("one", { pendingPermissions })])).rows[0];
  const pick = session => work.pickedRequest(session, work.triage([session], "", "Open")[0].key);
  const other = { ...question, id: "z" };
  const multiple = row(question, other);
  const picked = pick(multiple);
  assert.equal(selectedQuestion(multiple, undefined), undefined);
  assert.equal(selectedQuestion(row(question), undefined)?.id, "q");
  assert.equal(selectedQuestion(row(other, question), picked)?.id, "q");
  assert.equal(selectedQuestion(row(question), pick(row(question, question))), undefined);
  for (const update of [row(), row(other), row(question, question), row({ ...question, kind: "tool" }),
    row({ ...question, title: "Replacement" })]) assert.equal(selectedQuestion(update, picked), undefined);
});

async function reader(t, requests = [question]) {
  const h = fake();
  h.entries = [entry("one", { pendingPermissions: requests })];
  const observation = start(t, h);
  await flush();
  const view = observation.latest();
  const row = view.rows[0];
  const chat = await directory.checkedChat("east", view, row);
  assert.ok(chat);
  return { h, ...observation, view, row, chat };
}

test("option reader uses only the fresh selected question, never the directory, a tool or a sibling", async t => {
  const reads = [];
  function guarded(id, kind = "question") {
    return { id, kind, get input() { reads.push(id); throw Error("private"); } };
  }
  const other = guarded("other"), tool = guarded("tool", "tool");
  const { h, view, row, chat, views } = await reader(t, [guarded("q"), other, tool]);
  const pick = id => work.pickedRequest(row, work.triage([row], "", "Open").find(i => i.request.id === id).key);
  assert.deepEqual(reads, []);
  const count = h.queries.length;
  assert.equal(await view.readOptions(chat, row, undefined, () => true), undefined);
  assert.equal(await view.readOptions(chat, row, pick("tool"), () => true), undefined);
  assert.equal(await view.readOptions(chat, row, { ...pick("q"), sessionKey: "wrong" }, () => true), undefined);
  assert.equal(h.queries.length, count);
  const preview = "**Plain text**\n[No links](https://example.org)";
  const live = { id: "q", kind: "question", get input() {
    reads.push("selected");
    return { get command() { reads.push("command"); }, questions: [
      { ...form, multiSelect: true, isOther: true, metadata: "private" },
      { header: "Notes", question: "Why?", options: [], placeholder: "private" },
      { header: "Save", question: "Save?", options: [{ label: "Yes", preview, command: "private" }] },
      { header: "Details", question: "How?", options: [{ label: "Auto" }], allowOther: true },
    ] };
  } };
  h.entries = [entry("two", { pendingPermissions: [guarded("q")] }),
    entry("one", { pendingPermissions: [tool, other, live] })];
  const result = await view.readOptions(chat, row, pick("q"), () => true);
  assert.deepEqual(result, [
    { ...form, multiSelect: true, freeform: true },
    { header: "Notes", question: "Why?", options: [], multiSelect: false, freeform: true },
    { header: "Save", question: "Save?", options: [{ label: "Yes", preview }], multiSelect: false, freeform: false },
    { header: "Details", question: "How?", options: [{ label: "Auto" }], multiSelect: false, freeform: true },
  ]);
  assert.deepEqual(reads, ["selected"]);
  assert.equal(h.queries.length, count + 1);
  assert.deepEqual(h.queries.at(-1), h.queries[1]);
  assert.doesNotMatch(JSON.stringify(views), /private|Rebuild|hour|preview/);
});

test("option reader treats null optional text and flags as absent without losing native choices", async t => {
  const questions = [{ ...form, multiSelect: null, allowOther: null, isOther: null, options: [
    { label: "Missing products", description: null, preview: null }, { ...form.options[1], preview: null },
  ] }, { ...form, allowOther: null, isOther: true }];
  const { view, row, chat } = await reader(t, [{ ...question, input: { questions } }]);
  assert.deepEqual(await view.readOptions(chat, row, undefined, () => true), [
    { ...form, options: [{ label: "Missing products" }, form.options[1]], multiSelect: false, freeform: false },
    { ...form, multiSelect: false, freeform: true },
  ]);
});

test("option reader rejects malformed forms as a whole without disclosing errors or dropping choices", async t => {
  const { h, view, row, chat } = await reader(t);
  for (const questions of [null, {}, [], [null], [form, { ...form, header: null }], [{ ...form, question: " " }],
    [{ ...form, options: null }], [{ ...form, options: [form.options[0], {}] }],
    [{ ...form, options: [{ label: "X", description: 1 }] }], [{ ...form, options: [{ label: "X", preview: {} }] }],
    [{ ...form, allowOther: "yes" }], [{ ...form, multiSelect: 1 }]]) {
    h.entries = [entry("one", { pendingPermissions: [{ ...question, input: { questions } }] })];
    assert.equal(await view.readOptions(chat, row, undefined, () => true), undefined);
  }
  h.entries = [entry("one", { pendingPermissions: [{ ...question, get input() { throw Error("private"); } }] })];
  assert.equal(await view.readOptions(chat, row, undefined, () => true), undefined);
  assert.ok(view.current());
});

test("option reader refuses duplicate, wrong, changed and stale targets before touching input", async t => {
  let reads = 0;
  const live = { ...question, get input() { reads++; return { questions: [form] }; } };
  const { h, view, row, chat, watcher } = await reader(t);
  const pick = work.pickedRequest(row, work.triage([row], "", "Open")[0].key);
  const read = () => view.readOptions(chat, row, pick, () => true);
  h.entries = [entry("one", { pendingPermissions: [live] })];
  for (const wrong of [{ hostId: "west" }, { agentId: "two" }, { key: "old" }]) {
    assert.equal(await view.readOptions({ ...chat, ...wrong }, row, pick, () => true), undefined);
  }
  assert.equal(await view.readOptions(chat, { ...row }, pick, () => true), undefined);
  for (const requests of [[], [live, live], [live, { ...question, kind: "tool" }],
    [{ ...question, kind: "tool" }], [{ ...question, id: "other" }], [{ ...question, title: "Replacement" }]]) {
    h.entries = [entry("one", { pendingPermissions: requests })];
    assert.equal(await read(), undefined);
  }
  h.entries = [entry("one", { pendingPermissions: [live] }), entry("one")];
  assert.equal(await read(), undefined);
  await flush();
  h.entries = [entry("one", { pendingPermissions: [live] })];
  assert.equal(await read(), undefined);
  watcher.stop();
  for (const requests of [[live, live], [{ ...question, id: " " }]]) {
    const r = await reader(t, requests);
    const selected = work.pickedRequest(r.row, work.triage([r.row], "", "Open")[0].key);
    assert.equal(await r.view.readOptions(r.chat, r.row, selected, () => true), undefined);
  }
  assert.equal(reads, 0);
});

test("reader requires a successful native chat check for this observation, not just matching identifiers", async t => {
  let reads = 0;
  const { h, view, row, chat } = await reader(t, [{ ...question, get input() { reads++; return { questions: [form] }; } }]);
  const count = h.queries.length;
  for (const unchecked of [null, undefined, { ...chat }]) {
    assert.equal(await view.readOptions(unchecked, row, undefined, () => true), undefined);
  }
  assert.equal(h.queries.length, count);
  assert.equal(reads, 0);
  const result = await view.readOptions(chat, row, undefined, () => true);
  assert.deepEqual(result, [{ ...form, freeform: false, multiSelect: false }]);
  assert.equal(reads, 1);
});

test("in-flight reader tolerates sibling refreshes only while the same question remains selected", async t => {
  const sibling = { ...question, id: "sibling", title: "Another question" };
  for (const [change, requests] of [
    ["removed", []], ["replaced", [sibling]], ["renamed", [{ ...question, title: "New question" }]],
    ["permission", [{ ...question, kind: "tool" }]], ["ambiguous", [question, question]],
    ["unchanged", [sibling, question]],
  ] as const) {
    const { h, view, row, chat, watcher, latest } = await reader(t);
    const picked = work.pickedRequest(row, work.triage([row], "", "Open")[0].key);
    let reads = 0;
    const list = h.api.agents.list;
    h.api.agents.list = async query => {
      h.api.agents.list = list;
      h.entries = [entry("one", { pendingPermissions: [{ ...question, get input() {
        reads++; return { questions: [form] };
      } }] })];
      const page = await list(query);
      h.entries = [entry("one", { pendingPermissions: requests }), entry("two", { status: "running" })];
      watcher.refresh();
      await flush();
      return page;
    };
    const result = await view.readOptions(chat, row, picked, () => true);
    assert.notEqual(latest().rows[0], row);
    assert.deepEqual(result, change === "unchanged" ? [{ ...form, multiSelect: false, freeform: false }] : undefined, change);
    assert.equal(reads, change === "unchanged" ? 1 : 0, change);
  }
});

test("option reader checks caller on both sides of the page and discards late results after back or refresh", async t => {
  for (const change of ["before", "after", "grants", "failure", "client", "subscription", "back", "refresh", "stop"]) {
    const { h, view, row, chat, latest, watcher, source } = await reader(t);
    let active = true, reads = 0;
    h.entries = [entry("one", { pendingPermissions: [{ ...question, get input() {
      reads++; return { questions: [form] };
    } }] })];
    const count = h.queries.length;
    const list = h.api.agents.list;
    if (change === "before") h.account.id = "another";
    h.api.agents.list = async query => {
      const page = await list(query);
      if (change === "after") h.account.id = "another";
      if (change === "grants") h.account.permissions = [];
      if (change === "failure") throw Error("private");
      if (change === "client") source.api = fake().api;
      if (change === "subscription") h.subscription.subscriptionId = "new";
      if (change === "back") active = false;
      if (change === "stop") watcher.stop();
      if (change === "refresh") {
        h.api.agents.list = list;
        h.entries = [entry("one")];
        watcher.refresh();
        await flush();
      }
      return page;
    };
    assert.equal(await view.readOptions(chat, row, undefined, () => active), undefined, change);
    assert.equal(reads, 0, change);
    if (change === "before") assert.equal(h.queries.length, count);
    if (["before", "after", "grants"].includes(change)) assert.equal(latest().revoked, true);
    if (change === "failure") assert.equal(latest().message, "Could not read host");
  }
});

test("only a reader page timeout with verified access preserves the mounted chat", async t => {
  for (const change of ["timeout", "denied", "disconnect", "revoked", "recheck", "open"]) {
    const { h, view, row, chat, latest } = await reader(t);
    const list = h.api.agents.list;
    const timeout = Object.assign(Error("private"), { name: "DaemonConnectionError", code: "DAEMON_REQUEST_TIMEOUT" });
    h.api.agents.list = async () => {
      if (change === "denied") throw Object.assign(Error("private"), { name: "DaemonRpcError", code: "PERMISSION_DENIED" });
      if (change === "disconnect") throw Object.assign(timeout, { code: "DAEMON_CONNECTION_LOST" });
      if (change === "revoked") h.account.permissions = [];
      if (change === "recheck") h.api.access.status = async () => { throw timeout; };
      throw timeout;
    };
    if (change === "open") assert.equal(await directory.checkedChat("east", view, row), undefined);
    else assert.equal(await view.readOptions(chat, row, undefined, () => true), undefined);
    assert.equal(view.current(), change === "timeout", change);
    if (change === "revoked") assert.equal(latest().revoked, true);
    if (change === "timeout") {
      assert.equal(latest(), view);
      h.api.agents.list = list;
      h.entries = [entry("one", { pendingPermissions: [{ ...question, input: { questions: [form] } }] })];
      assert.deepEqual(await view.readOptions(chat, row, undefined, () => true),
        [{ ...form, multiSelect: false, freeform: false }]);
    }
  }
});

test("reader rechecks revocation on page failure and skips the page if closed during the first check", async t => {
  const { h, view, row, chat, latest } = await reader(t);
  const count = h.queries.length;
  const status = h.api.access.status;
  let active = true;
  h.api.access.status = async () => { active = false; return status(); };
  assert.equal(await view.readOptions(chat, row, undefined, () => active), undefined);
  assert.equal(h.queries.length, count);
  h.api.access.status = status;
  h.api.agents.list = async () => { h.account.permissions = []; throw Error("private"); };
  assert.equal(await view.readOptions(chat, row, undefined, () => true), undefined);
  assert.equal(latest().revoked, true);
  assert.equal(latest().message, "Missing workspace.read permission");
});

test("one host losing access cannot replace another host's identically named agent", async t => {
  const east = fake();
  const west = fake();
  const a = start(t, east);
  let b;
  const watcher = observeHost("west", () => west.api, v => { b = v; });
  t.after(watcher.stop);
  await flush();
  const selected = b.rows[0];
  const choice = { serverId: "west", key: selected.key, scope: b.scope };
  const views = () => new Map([["east", a.latest()], ["west", b]]);
  const target = () => directory.selectedSession(choice, views());
  assert.equal(target()?.row, selected);
  assert.equal(target()?.view, b);
  assert.equal((await directory.checkedChat(selected.serverId, target().view, selected))?.hostId, "west");
  assert.equal(await directory.checkedChat("west", a.latest(), selected), undefined);
  const opened = [];
  assert.equal(await b.open(a.latest().rows[0], target => opened.push(target)), false);
  east.account.id = "different";
  a.watcher.refresh();
  await flush();
  assert.deepEqual(a.latest().rows, []);
  assert.equal(target()?.row, selected);
  assert.equal(directory.selectedSession(choice, new Map([["east", a.latest()]])), undefined);
  assert.equal(directory.selectedSession({ ...choice, scope: {} }, views()), undefined);
  assert.equal(await b.open(b.rows[0], target => opened.push(target)), true);
  assert.deepEqual(opened, [{ serverId: "west", agentId: "one" }]);
  watcher.stop();
  assert.equal(target(), undefined);
});

async function choiceFixture(t, ready = Promise.resolve()) {
  const h = fake();
  const question = { header: "Search index", question: "Rebuild which products?", allowOther: true,
    options: [{ label: "Missing products", description: "private details" }, { label: "All regions" }] };
  const request = { id: "index", kind: "question", provider: "claude", input: { questions: [question] } };
  const turn = { turnId: "turn", startedAt: "2026-01-02T03:04:00Z" };
  const agent = (pendingPermissions = [request]) =>
    entry("one", { activeTurn: turn, provider: "claude", pendingPermissions });
  h.entries = [agent()];
  const listeners = [];
  let releases = 0;
  h.api.agents.ref = id => {
    assert.equal(id, "one");
    return { timeline: { subscribe(listener) {
      listeners.push(listener);
      return Object.assign(() => { releases++; }, { ready });
    } } };
  };
  const { latest, watcher } = start(t, h);
  await flush();
  const view = latest(), row = view.rows[0];
  const chat = await directory.checkedChat("east", view, row);
  const picked = work.pickedRequest(row, work.triage([row], "", "Open")[0].key);
  const values = [];
  const watch = (target = chat, selected = picked) =>
    view.watchChoice(target, row, selected, value => values.push(value));
  const event = () => ({ type: "permission_resolved", requestId: "index", provider: "claude",
    resolution: { behavior: "allow", updatedInput: { questions: [structuredClone(question)],
      answers: { "Search index": "Missing products", "Rebuild which products?": "Missing products" } } } });
  const send = (payload = event(), agentId = "one") => listeners[0]({ agentId, event: payload });
  const sample = async (item = agent([])) => { h.entries = [item]; watcher.refresh(); await flush(); };
  return { h, view, chat, picked, request, agent, watch, listeners, event, send, sample, values,
    latest, watcher, get releases() { return releases; } };
}

async function replyFixture(t, change = () => {}) {
  const h = fake();
  const question = { header: "Search index", question: "Rebuild every region or only the missing products?",
    options: [{ label: "Missing products", description: "Repair 120 missing records and reopen the storefront in minutes." },
      { label: "All regions", description: "Rebuild the entire index and keep search offline for an hour." }],
    allowOther: true };
  const request = { id: "permission-6f43fde2-f2b6-4115-930c-d494172d1be1", provider: "claude", kind: "question",
    name: "AskUserQuestion", title: question.question, description: "Missing products / All regions",
    input: { questions: [question] } };
  const agent = entry("one", { provider: "claude", status: "running", activeTurn: { turnId: "turn" },
    pendingPermissions: [request] });
  h.entries = [agent];
  h.account.service = false;
  h.account.permissions.push("workspace.write", "daemon.manage");
  let event, reply, open = true;
  const timeline = Object.assign(() => {}, { ready: Promise.resolve(), subscriptionId: "timeline" });
  const calls = [], receipts = [];
  const ref = { id: "one", address: { agentId: "one", serverId: "east" },
    timeline: { subscribe(fn) {
      event = value => fn({ agentId: "one", event: value });
      return timeline;
    } },
    async respondToPermission(options) { calls.push(options); },
  };
  h.api.agents.ref = () => ref;
  const data = { h, request, question, agent: agent.agent, ref, calls, receipts, timeline };
  change(data);
  const { latest, source, watcher } = start(t, h);
  await flush();
  const view = latest(), row = view.rows[0];
  const chat = await directory.checkedChat("east", view, row);
  const picked = work.pickedRequest(row, work.triage([row], "", "Attention")[0].key);
  const stop = view.watchChoice(chat, row, picked, value => receipts.push(value));
  const snapshot = await view.readOptions(chat, row, picked, () => open, action => { reply = action; });
  await flush();
  return { ...data, snapshot, reply, stop, source, watcher, event, close() { open = false; },
    follow: () => work.requestFollowUp(latest().rows[0], picked, []) };
}

function openCodeForm({ request, agent, question }) {
  request.provider = agent.provider = "opencode";
  request.id = "index-scope";
  request.name = "question";
  request.title = "Question";
  delete request.description;
  question.multiSelect = false;
  for (const option of question.options) option.value = option.label;
}

test("compact preview offers one exact label only, never takes an advisory wait for a receipt", async t => {
  for (const provider of ["claude", "opencode"]) {
    const f = await replyFixture(t, provider === "opencode" ? openCodeForm : undefined);
    assert.equal(typeof f.reply, "function");
    assert.deepEqual(f.calls, []);
    assert.equal(f.snapshot[0].options[1].description, f.question.options[1].description);
    const sent = f.reply("Missing products");
    await f.reply("All regions");
    assert.equal(await sent, "checking");
    await f.reply("Missing products");
    const requestId = provider === "claude" ? "permission-6f43fde2-f2b6-4115-930c-d494172d1be1" : "index-scope";
    assert.deepEqual(f.calls, [{ requestId, wait: true, response: {
      behavior: "allow", updatedInput: { questions: [f.question],
        answers: { "Search index": "Missing products", [f.question.question]: "Missing products" } },
    } }]);
    assert.deepEqual(f.receipts, []);
    f.event({ type: "permission_resolved", requestId: f.request.id, provider, resolution: f.calls[0].response });
    assert.deepEqual(f.receipts, []);
    f.agent.pendingPermissions = [];
    f.watcher.refresh();
    await flush();
    assert.deepEqual(f.receipts, ["Missing products"]);
  }
});

test("Claude accepts only AskUserQuestion with its exact summary, optional tool ID and empty suggestions", async t => {
  for (const extra of [{ suggestions: [] }, { metadata: { toolUseId: "toolu_123" } },
    { metadata: { toolUseId: "toolu_123" }, suggestions: [] }]) {
    const f = await replyFixture(t, ({ request, question }) => {
      Object.assign(request, extra);
      question.multiSelect = false;
    });
    assert.equal(typeof f.reply, "function");
    await f.reply("All regions");
    assert.deepEqual(f.calls[0].response.updatedInput, { questions: [f.question],
      answers: { "Search index": "All regions", [f.question.question]: "All regions" } });
  }
  for (const extra of [
    { name: "question" }, { id: "index-scope" }, { id: "permission-not-a-uuid" },
    { title: "Question" }, { description: "All regions / Missing products" },
    { description: undefined }, { metadata: {} }, { metadata: { toolUseId: "" } },
    { metadata: { toolUseId: " " } }, { metadata: { toolUseId: 7 } },
    { metadata: { toolUseId: "toolu_1", planText: "PRIVATE" } },
    { suggestions: [{ type: "addRules" }] }, { suggestions: {} }, { suggestions: null },
    { actions: [] }, { detail: { type: "question" } }, { unknown: true },
  ]) {
    const f = await replyFixture(t, ({ request }) => Object.assign(request, extra));
    assert.equal(f.reply, undefined, JSON.stringify(extra));
  }
  const stale = await replyFixture(t, ({ request }) => { request.metadata = { toolUseId: "toolu_1" }; });
  stale.request.metadata.toolUseId = "toolu_2";
  assert.equal(await stale.reply("All regions"), "unsent");
  assert.deepEqual(stale.calls, []);
});

test("OpenCode v1 metadata and non-identity or mixed v2 values always stay in chat", async t => {
  for (const change of [
    f => { f.request.metadata = { source: "opencode_question" }; },
    f => {
      f.request.metadata = { source: "opencode_question", messageID: "m", callID: "c" };
      delete f.question.multiSelect;
      for (const option of f.question.options) delete option.value;
      f.question.options[0].label = "Yes, continue";
    },
    f => { f.question.options[1].value = "opaque"; },
    f => { f.question.options[1].value = f.question.options[0].label; },
    f => { delete f.question.options[1].value; },
    f => { f.request.suggestions = []; },
    f => { f.request.description = "Missing products / All regions"; },
    f => { f.request.name = "AskUserQuestion"; },
  ]) {
    const f = await replyFixture(t, data => { openCodeForm(data); change(data); });
    assert.equal(f.reply, undefined, String(change));
    assert.deepEqual(f.calls, []);
  }
});

test("a successful wait after bare form.replied or a dropped form never verifies an answer", async t => {
  for (const resolution of [{ behavior: "allow" }, { behavior: "deny", message: "OpenCode no longer has this request." }]) {
    const f = await replyFixture(t, openCodeForm);
    const wait = Promise.withResolvers<void>();
    t.after(() => wait.resolve());
    let attempts = 0;
    f.ref.respondToPermission = options => { f.calls.push(options); return wait.promise; };
    const result = f.reply("All regions", () => { attempts++; });
    await flush();
    assert.equal(attempts, 1);
    assert.equal(f.follow(), undefined);
    f.event({ type: "permission_resolved", provider: "opencode", requestId: f.request.id, resolution });
    f.agent.pendingPermissions = [];
    f.watcher.refresh();
    await flush();
    assert.equal(f.follow()?.kind, "Question");
    assert.deepEqual(f.receipts, []);
    wait.resolve();
    assert.equal(await result, "unconfirmed");
    await f.reply("All regions");
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.receipts, []);
  }
});

test("a different complete response cannot verify the direct reply, and changed checks do not dispatch", async t => {
  const f = await replyFixture(t, openCodeForm);
  await f.reply("Missing products");
  const resolution = structuredClone(f.calls[0].response);
  resolution.updatedInput.answers = { "Search index": "All regions", [f.question.question]: "All regions" };
  f.event({ type: "permission_resolved", provider: "opencode", requestId: f.request.id, resolution });
  f.agent.pendingPermissions = [];
  f.watcher.refresh();
  await flush();
  assert.deepEqual(f.receipts, []);
  const stale = await replyFixture(t, openCodeForm);
  stale.question.options[1].value = "opaque";
  let dispatches = 0;
  assert.equal(await stale.reply("Missing products", () => { dispatches++; }), "unsent");
  assert.equal(dispatches, 0);
  assert.deepEqual(stale.calls, []);
});

test("no inline offer for nonowners, read-only, ambiguous or non-label forms", async t => {
  for (const change of [
    f => f.h.account.service = true, f => f.h.account.permissions.pop(),
    f => f.h.account.permissions.splice(1, 1), f => f.agent.activeTurn = null,
    f => f.agent.provider = "opencode", f => f.request.name = "Bash",
    f => f.request.kind = "tool", f => f.request.detail = { type: "shell", command: "PRIVATE" },
    f => f.request.actions = [], f => f.request.input.extra = true,
    f => f.request.metadata = { source: "unknown" }, f => f.request.mcp = { server: "a", tool: "question" },
    f => f.request.input.answers = {},
    f => f.request.input.questions.push(f.question), f => f.question.multiSelect = true,
    f => f.question.dynamic = true, f => f.question.options[1].preview = "<b>hello</b>",
    f => f.question.options[1].value = "opaque",
    f => { openCodeForm(f); for (const option of f.question.options) option.value = "Missing products"; },
    f => f.question.header = "__proto__",
    f => f.question.options[0].description = " ", f => f.agent.pendingPermissions.push(f.request),
    f => f.agent.pendingPermissions.push({ id: "another", kind: "tool" }),
    f => f.ref.address.serverId = "other", f => delete f.ref.respondToPermission,
  ]) {
    const f = await replyFixture(t, change);
    assert.equal(f.reply, undefined, String(change));
    assert.deepEqual(f.calls, []);
  }
});

for (const label of ["Missing products", "Missing products (Recommended)", "Other"]) {
  test(`no inline offer for ${label} even with a matching Claude summary`, async t => {
    const f = await replyFixture(t, ({ question, request }) => {
      question.options[1].label = label;
      request.description = `Missing products / ${label}`;
    });
    assert.equal(f.reply, undefined);
    assert.deepEqual(f.calls, []);
  });
}

test("press rechecks the full preview, live subscription, chat, caller and address after awaits", async t => {
  for (const change of [
    f => f.question.options[0].description += " Changed.", f => f.question.allowOther = false,
    f => f.request.kind = "tool", f => f.request.name = "other", f => f.request.title = "Updated",
    f => f.agent.activeTurn.turnId = "new", f => f.agent.workspaceId = "different",
    f => f.agent.provider = "opencode", f => f.agent.pendingPermissions = [],
    f => f.agent.pendingPermissions.push({ id: "tool", kind: "tool" }),
    f => f.h.entries.push(f.h.entries[0]), f => f.h.account.id = "new",
    f => f.h.subscription.subscriptionId = "reconnected", f => f.source.api = fake().api,
    f => f.ref.address.agentId = "wrong", f => f.ref.id = "wrong", f => f.close(), f => f.stop(),
    f => f.timeline.subscriptionId = "replacement",
    f => f.h.observer.update({ type: "agent_update", payload: { kind: "remove", agentId: "one" } }),
    f => f.h.observer.update({ type: "agent_update", payload: { kind: "upsert", agent: f.agent } }),
    f => f.event({ type: "permission_requested", request: f.request }),
    f => f.event({ type: "permission_resolved", requestId: f.request.id, provider: "claude", resolution: { behavior: "deny" } }),
    f => f.event({ type: "turn_canceled" }), f => f.event({ type: "replacement" }),
  ]) {
    const f = await replyFixture(t);
    const gate = Promise.withResolvers<void>();
    const list = f.h.api.agents.list;
    f.h.api.agents.list = async q => { await gate.promise; return list(q); };
    const run = f.reply("All regions");
    await flush();
    change(f);
    gate.resolve();
    await run;
    assert.deepEqual(f.calls, [], String(change));
  }
});

test("a resolution with a substituted consequence is not an inline receipt", async t => {
  const f = await replyFixture(t);
  await f.reply("All regions");
  const resolution = structuredClone(f.calls[0].response);
  resolution.updatedInput.questions[0].options[1].description += " Changed.";
  f.event({ type: "permission_resolved", requestId: f.request.id, provider: "claude", resolution });
  f.agent.pendingPermissions = [];
  f.watcher.refresh();
  await flush();
  assert.deepEqual(f.receipts, []);
});

test("unsupported answers, expired previews and uncertain failures cannot replay", async t => {
  for (const label of ["", "Other", "All regions ", "FREE TEXT"]) {
    const f = await replyFixture(t);
    await f.reply(label);
    assert.deepEqual(f.calls, []);
  }
  const stale = await replyFixture(t);
  stale.question.options[0].description += " Changed.";
  stale.watcher.refresh();
  await flush();
  stale.question.options[0].description = stale.snapshot[0].options[0].description;
  await stale.reply("All regions");
  assert.deepEqual(stale.calls, []);
  const f = await replyFixture(t);
  const gate = Promise.withResolvers<void>();
  f.ref.respondToPermission = options => { f.calls.push(options); return gate.promise; };
  const sent = f.reply("All regions");
  await flush();
  f.stop();
  const reopened = await replyFixture(t);
  assert.equal(reopened.reply, undefined);
  gate.reject(Error("PRIVATE"));
  assert.equal(await sent, "unconfirmed");
  await f.reply("All regions");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.receipts, []);
});

test("live choice is scoped to the selected chat, not a row, timeline history or actor", async t => {
  const f = await choiceFixture(t);
  f.watch({ ...f.chat });
  f.watch(f.chat, null);
  f.watch(f.chat, { ...f.picked, ambiguous: true });
  f.watch(f.chat, { ...f.picked, sessionKey: "wrong" });
  await flush();
  assert.equal(f.listeners.length, 0);
  const stop = f.watch();
  await flush();
  assert.equal(f.listeners.length, 1);
  let touched = false;
  const unrelated = { get resolution() { touched = true; throw Error(); } };
  f.send({ type: "timeline", get item() { touched = true; throw Error(); } });
  f.send(Object.assign(unrelated, { type: "permission_resolved", requestId: "other" }));
  f.send(f.event(), "another");
  assert.equal(touched, false);
  f.send();
  await f.sample(f.agent());
  assert.deepEqual(f.values, [], "the request is still pending");
  await f.sample();
  assert.deepEqual(f.values, ["Missing products"]);
  assert.doesNotMatch(JSON.stringify(f.latest().rows), /products|private/);
  f.send({ type: "rewind" });
  assert.equal(f.values.at(-1), undefined);
  stop();
  assert.equal(f.releases, 1);
});

test("live receipts retain native punctuation until a new request or turn", async t => {
  for (const [label, next] of [
    ["Missing products (Recommended)", "permission_requested"], ["Re-index", "turn_started"],
    ["Don't ship", "turn_started"], ["Yes, continue", "permission_requested"],
    ["Re-index, don't ship (Recommended)", "turn_started"],
  ]) {
    const f = await choiceFixture(t);
    f.request.input.questions[0].options[0].label = label;
    const stop = f.watch();
    await flush();
    assert.equal(f.listeners.length, 1, label);
    const event = f.event(), input = event.resolution.updatedInput, q = input.questions[0];
    input.answers = { [q.header]: label, [q.question]: label };
    f.send(event);
    assert.deepEqual(f.values, []);
    await f.sample();
    assert.deepEqual(f.values, [label]);
    f.send({ type: next });
    assert.deepEqual(f.values, [label, undefined]);
    stop();
  }
});

test("receipt punctuation is internal only; arbitrary suffixes, flags and controls invalidate the whole form", async t => {
  for (const label of ["re-index", "Re--index", "Run -f", "Run --help", "Retry-", "'Ship'", "Don''t ship",
    "Yes,continue", "Yes,  continue", "Yes,", "Yes (recommended)", "Yes (Recommended) now",
    "Yes (Recommended) (Recommended)", "Yes (private)", "Yes; continue", "Yes,\ncontinue", "Yes\u202e",
    "A".repeat(51) + " (Recommended)"]) {
    const f = await choiceFixture(t);
    f.request.input.questions[0].options[1].label = label;
    const stop = f.watch();
    await flush();
    assert.equal(f.listeners.length, 0, label);
    stop();
  }
});

test("no receipt for an unknown, unsafe, ambiguous or non-single-choice answer", async t => {
  for (const change of ["provider", "turn", "deny", "checkbox", "text", "extra", "oneKey", "conflict",
    "duplicate", "changed", "multiple", "shell", "long", "control", "malformed", "twice"]) {
    const f = await choiceFixture(t);
    if (["shell", "long", "control"].includes(change)) {
      f.request.input.questions[0].options[0].label = { shell: "rm -rf /", long: "A".repeat(200), control: "A\nB" }[change];
    }
    const stop = f.watch();
    await flush();
    const event = f.event(), input = event.resolution.updatedInput, q = input.questions[0];
    if (change === "provider") event.provider = "other";
    if (change === "turn") event.turnId = "other";
    if (change === "deny") event.resolution.behavior = "deny";
    if (change === "checkbox") q.multiSelect = true;
    if (change === "text") input.answers = { [q.header]: "free text", [q.question]: "free text" };
    if (change === "extra") input.answers.secret = "anything";
    if (change === "oneKey") delete input.answers[q.header];
    if (change === "conflict") input.answers[q.question] = "All regions";
    if (change === "duplicate") q.options.push(q.options[0]);
    if (change === "changed") q.question = "Another question?";
    if (change === "multiple") input.questions.push(q);
    if (["shell", "long", "control"].includes(change)) {
      input.answers = { [q.header]: q.options[0].label, [q.question]: q.options[0].label };
    }
    if (change === "malformed") Object.defineProperty(input, "answers", { get() { throw Error(); } });
    if (f.listeners.length) {
      f.send(event);
      if (change === "twice") f.send();
    }
    await f.sample();
    assert.deepEqual(f.values.filter(Boolean), [], change);
    stop();
    assert.ok(f.view.current(), change);
  }
});

test("selection lifetime, reused IDs and timeline resets invalidate live evidence", async t => {
  for (const change of ["replacement", "subscription_restored", "rewind", "error", "changed", "duplicate",
    "reused", "turn", "account", "disconnect", "switch", "late", "missing", "abort"]) {
    const f = await choiceFixture(t);
    const stop = f.watch();
    if (change === "abort") {
      stop();
      await flush();
      assert.equal(f.listeners.length, 0);
      continue;
    }
    await flush();
    if (change === "late") await f.sample();
    f.send();
    if (change === "switch") stop();
    else if (change === "account") f.h.account.id = "new";
    else if (change === "disconnect") f.h.observer.snapshot({});
    else if (change === "missing") await f.sample(entry("different"));
    else if (change === "duplicate") await f.sample(f.agent([f.request, f.request]));
    else if (change === "changed") await f.sample(f.agent([{ ...f.request, title: "New question" }]));
    else if (change === "turn") {
      const next = f.agent([]);
      next.agent.activeTurn = { turnId: "next" };
      await f.sample(next);
    } else if (change === "reused") {
      await f.sample();
      await f.sample(f.agent());
    } else if (change !== "late") f.send({ type: change });
    await f.sample();
    assert.equal(f.values.at(-1), undefined, change);
    assert.equal(f.releases, 1, change);
    stop();
    assert.equal(f.releases, 1, change);
  }
});

test("timeline readiness failures and a stale source do not break native chat", async t => {
  for (const change of ["reject", "throw", "removed", "duplicate", "revoke"]) {
    const gate = Promise.withResolvers<void>();
    const f = await choiceFixture(t, gate.promise);
    if (change === "throw") f.h.api.agents.ref = () => { throw Error(); };
    if (change === "removed") f.h.entries = [f.agent([])];
    if (change === "duplicate") f.h.entries = [f.agent([f.request, f.request])];
    if (change === "revoke") f.h.account.permissions = [];
    const stop = f.watch();
    await flush();
    if (change === "reject") {
      gate.reject(Error("subscription unavailable"));
      await flush();
      assert.equal(f.releases, 1);
      f.send();
    } else assert.equal(f.listeners.length, 0, change);
    assert.equal(f.view.current(), change !== "revoke", change);
    assert.deepEqual(f.values.filter(Boolean), []);
    stop();
  }
});

test("live evidence rejects changed turns, reset, and unrecognized checkbox or tool forms", async t => {
  for (const change of ["early", "turn", "reset", "checkbox", "tool", "command", "request", "superseded"]) {
    const gate = Promise.withResolvers<void>();
    const f = await choiceFixture(t, gate.promise);
    if (change === "turn") f.h.entries[0].agent.activeTurn = { turnId: "another", startedAt: "later" };
    if (change === "command") f.request.input.questions[0].options[0].label = "git status";
    if (change !== "early") gate.resolve();
    const stop = f.watch();
    await flush();
    const event = f.event(), input = event.resolution.updatedInput;
    if (change === "checkbox") input.questions[0].type = "checkbox";
    if (change === "tool") input.command = "test";
    if (change === "command") input.answers = { "Search index": "git status", "Rebuild which products?": "git status" };
    if (change === "superseded") {
      f.watch();
      await flush();
    }
    if (f.listeners.length) {
      f.send(event);
      if (change === "reset") f.send({ type: "reset" });
      if (change === "request") f.send({ type: "permission_requested", get request() { throw Error(); } });
    }
    gate.resolve();
    await f.sample();
    assert.deepEqual(f.values.filter(Boolean), [], change);
    stop();
    assert.equal(f.releases, f.listeners.length);
  }
});

test("receipt needs the original active turn and request provider, never tool-like option labels", async t => {
  for (const change of ["provider", "same-time-turn", "command", "synthetic"]) {
    const f = await choiceFixture(t);
    if (change === "provider") f.request.provider = "different";
    if (change === "same-time-turn") {
      const live = f.agent();
      live.agent.activeTurn = { ...live.agent.activeTurn, turnId: "different" };
      f.h.entries = [live];
    }
    if (change === "command") f.request.input.questions[0].options[0].label = "make build";
    const stop = f.watch(change === "synthetic"
      ? Object.assign(Object.create(Object.getPrototypeOf(f.chat)), f.chat) : f.chat);
    await flush();
    assert.equal(f.listeners.length, 0, change);
    stop();
  }
});

test("a malformed option or an indistinguishable choice cannot support evidence", async t => {
  for (const change of ["description", "other", "case"]) {
    const f = await choiceFixture(t);
    const stop = f.watch();
    await flush();
    const event = f.event(), options = event.resolution.updatedInput.questions[0].options;
    if (change === "description") options[0].description = { command: "secret" };
    if (change === "other") options[0].preview = ["secret"];
    if (change === "case") options[1].label = "Missing Products";
    f.send(event);
    await f.sample();
    assert.deepEqual(f.values, [], change);
    stop();
  }
});

test("removed agent cannot be opened through a retained view after reconciliation", async t => {
  const h = fake();
  const { latest, watcher } = start(t, h);
  await flush();
  const old = latest();
  h.entries = [];
  watcher.refresh();
  await flush();
  h.entries = [entry("one")];
  const opened = [];
  assert.equal(await old.open(old.rows[0], target => opened.push(target)), false);
  assert.deepEqual(opened, []);
  assert.deepEqual(latest().rows, []);
});

test("when a chat target disappears, keep the same scope and the remaining healthy sessions", async t => {
  const h = fake();
  h.entries = [entry("target"), entry("other")];
  const { latest } = start(t, h);
  await flush();
  const before = latest();
  h.entries = [entry("other", { status: "running" })];
  const opened = [];
  assert.equal(await before.open(before.rows[0], target => opened.push(target)), false);
  await flush();
  assert.deepEqual(opened, []);
  assert.equal(latest().scope, before.scope);
  assert.deepEqual(latest().rows.map(r => [r.id, r.state]), [["other", "Running"]]);
  assert.equal(h.releases, 0);
  assert.equal(h.queries.filter(q => q.subscribe).length, 1);
});

test("scope change during directory read discards the old result", async t => {
  const h = fake();
  const list = h.api.agents.list;
  h.api.agents.list = async query => {
    const response = await list(query);
    h.account = { ...h.account, id: "another" };
    return response;
  };
  const { views } = start(t, h);
  await flush();
  assert.ok(views.every(v => !v.rows.length));
  assert.equal(h.releases, 1);
});

test("chat rechecks host, identity, grants, subscription and visible agent, including after awaits", async t => {
  const opened = [];
  for (const change of ["none", "account", "grants", "subscription", "workspace", "removed", "during", "late"]) {
    const h = fake();
    const { latest, watcher } = start(t, h);
    await flush();
    const view = latest();
    const list = h.api.agents.list;
    if (change === "account") h.account.id = "another";
    if (change === "grants") h.account.permissions.push("workspace.write");
    if (change === "subscription") h.subscription.subscriptionId = "other";
    if (change === "workspace") h.entries = [entry("one", { workspaceId: "other" })];
    if (change === "removed") h.entries = [];
    if (change === "during") h.api.agents.list = async q => { h.account.id = "other"; return list(q); };
    const opening = view.open(view.rows[0], target => opened.push(target));
    if (change === "late") watcher.stop();
    assert.equal(await opening, change === "none", change);
    watcher.stop();
  }
  assert.deepEqual(opened, [{ serverId: "east", agentId: "one" }]);
});

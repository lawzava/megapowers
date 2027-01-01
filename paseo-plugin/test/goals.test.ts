import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { goalControl } from "../server/control.ts";
import { project } from "../shared/goals.ts";

const scope = { hostId: "host", accountId: "owner" };
const create = { kind: "create", goalId: "g", target: "Ship", acceptance: "Tests pass" };
const plan = (taskId, dependsOn = []) =>
  ({ kind: "plan", goalId: "g", taskId, title: taskId, dependsOn, reason: "Split work" });
const declare = (taskId, artifact = "sha-1") =>
  ({ kind: "declare", goalId: "g", taskId, status: "done", artifact, reason: null });
const check = (taskId, result = "pass") =>
  ({ kind: "check", goalId: "g", taskId, artifact: "sha-1", result, evidence: "ci/123" });
const review = (taskId, result = "accept") =>
  ({ kind: "review", goalId: "g", taskId, artifact: "sha-1", result, evidence: "review/456" });

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "factory-goals-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = { dataDir, host: { id: scope.hostId } };
  const account = { id: scope.accountId, service: false,
    permissions: ["daemon.manage", "workspace.read", "workspace.write"] };
  const agent = { id: "agent", workspaceId: "ws", status: "idle", archivedAt: null };
  const workspace = { id: "ws", archivingAt: null };
  const context = {
    account, origin: {},
    paseo: {
      access: { status: async () => ({ currentAccount: account }) },
      agents: { ref: () => ({ refresh: async () => ({ agent }) }), list: async () => ({ entries: [{ agent }] }) },
      workspaces: { ref: () => ({ refresh: async () => workspace }) },
    },
  };
  const api = goalControl(server);
  let revision = 0;
  const write = (change) => api.write({ ...scope, expectedRevision: revision,
    requestId: `r${revision}`, change }, context);
  const apply = async (...changes) => {
    for (const change of changes) {
      const result = await write(change);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.book.revision, ++revision);
    }
    const read = await api.read(scope, context);
    assert.equal(read.ok, true);
    return project(read.book)[0];
  };
  return { api, context, server, agent, workspace, apply, write };
}

test("the privileged API binds scope and edit before waiting for Paseo", async t => {
  const { api, context } = fixture(t);
  const input = { ...scope, requestId: "a", expectedRevision: 0, change: { ...create } };
  const pending = api.write(input, context);
  input.hostId = "different";
  input.change.target = "Swapped";
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.book.hostId, "host");
  assert.equal(result.book.events[0].change.target, "Ship");
  const request = { ...scope };
  const reading = api.read(request, context);
  request.hostId = "different";
  assert.deepEqual(await reading, result);
});

test("fresh reads, competing CAS, retried requests and host/account isolation", async t => {
  const { api, context, server } = fixture(t);
  const second = goalControl(server);
  const request = { ...scope, expectedRevision: 0, requestId: "a", change: create };
  const other = { ...request, requestId: "b", change: { ...create, goalId: "other" } };
  const results = await Promise.all([api.write(request, context), second.write(other, context)]);
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.deepEqual(results.find(r => !r.ok), { ok: false, code: "stale" });
  const [winner, loser] = results[0].ok ? [request, other] : [other, request];
  const latest = await second.write({ ...loser, expectedRevision: 1 }, context);
  assert.equal(latest.book.revision, 2);
  assert.equal(project(latest.book).length, 2);
  assert.deepEqual(await goalControl(server).read(scope, context), latest);
  assert.deepEqual(await api.write(winner, context), latest);
  assert.equal((await api.write({ ...winner, expectedRevision: 2 }, context)).ok, false);
  assert.equal((await api.write({ ...winner, change: loser.change }, context)).ok, false);
  const another = goalControl({ ...server, host: { id: "other" } });
  assert.equal((await another.read({ ...scope, hostId: "other" }, context)).book.revision, 0);
  context.account.id = "different";
  assert.equal((await api.read({ ...scope, accountId: "different" }, context)).book.revision, 0);
});

test("reject malformed inputs, unknown dependencies, duplicate edges and cycles atomically", async t => {
  const { apply, write, api, context } = fixture(t);
  await apply(create, plan("a"), plan("b", ["a"]));
  for (const change of [create, plan("a", ["b"]), plan("x", ["missing"]), plan("x", ["a", "a"]),
    plan("a", ["a"]), { ...plan("c"), title: "x".repeat(8193) }, { ...plan("c"), extra: true },
    { ...plan("c"), taskId: "" }, { ...check("a"), evidence: " " }, { kind: "erase" },
    { ...create, kind: "revise", reason: "Changed" }, null]) {
    assert.equal((await write(change)).ok, false);
  }
  assert.equal((await api.read(scope, context)).book.revision, 3);
});

test("blockers follow actual paths and require explicit decisions, without blocking siblings", async t => {
  const { apply, write } = fixture(t);
  const block = { ...declare("a"), status: "blocked", artifact: null, reason: "Choose target" };
  const goal = await apply(create, plan("a"), plan("b", ["a"]), plan("c", ["b"]), plan("d"), block);
  assert.deepEqual(goal.tasks[2].blockerPaths, [["c", "b", "a"]]);
  assert.deepEqual(goal.tasks[2].waitingOn, ["b"]);
  assert.deepEqual(goal.tasks[3].waitingOn, []);
  assert.deepEqual(goal.tasks[3].blockerPaths, []);
  assert.equal((await write(declare("a"))).ok, false);
  assert.equal((await write({ ...block, reason: "" })).ok, false);
  const decide = { kind: "decide", goalId: "g", taskId: "a", reason: "Use target B" };
  const next = await apply(decide);
  assert.deepEqual(next.tasks[2].blockerPaths, []);
  assert.deepEqual(next.tasks[2].waitingOn, ["b"]);
  assert.equal(next.tasks[0].status, "planned");
  assert.deepEqual(next.history.at(-1).change, decide);
  assert.equal((await write(decide)).ok, false);
});

test("operator checks and reviews bind the exact declaration; upstream changes stale only dependents", async t => {
  const { apply, write } = fixture(t);
  const goal = await apply(create, plan("a"), plan("b", ["a"]), plan("c"), declare("a"));
  assert.equal(goal.tasks[0].review, null);
  assert.equal((await write(review("a"))).ok, false);
  assert.equal((await write({ ...check("a"), artifact: "sha-2" })).ok, false);
  await apply(check("a", "fail"));
  assert.equal((await write(review("a"))).ok, false);
  await apply(check("a"), review("a", "reject"));
  const ready = await apply(review("a"), declare("b"), check("b"), review("b"),
    declare("c"), check("c"), review("c"));
  assert.equal(ready.tasks[1].review.result, "accept");
  const changed = await apply(declare("a", "sha-2"));
  assert.equal(changed.tasks[0].check, null);
  assert.equal(changed.tasks[1].review, null);
  assert.equal(changed.tasks[1].stale, true);
  assert.equal(changed.tasks[2].review.result, "accept");
  assert.equal((await write(check("b"))).ok, false);
  const revised = await apply({ ...create, kind: "revise", target: "Ship B", reason: "New target",
    evidence: "decision/42" });
  assert.equal(revised.tasks.length, 3);
  assert.equal(revised.tasks[2].stale, true);
  assert.equal(revised.tasks[2].check, null);
  assert.equal(revised.history[0].change.target, "Ship");
  assert.equal(revised.target, "Ship B");
  assert.equal((await write(check("c"))).ok, false);
});

test("replanning a shared prerequisite stales both arms and their join, not another goal", async t => {
  const { apply, write, api, context } = fixture(t);
  const reviewed = id => [declare(id), check(id), review(id)];
  const other = change => ({ ...change, goalId: "other" });
  await apply(create, plan("a"), plan("b", ["a"]), plan("c", ["a"]), plan("d", ["b", "c"]),
    ...["a", "b", "c", "d"].flatMap(reviewed), ...[create, plan("a"), ...reviewed("a")].map(other));
  assert.equal((await write(plan("a", ["d"]))).ok, false);
  const changed = await apply({ ...plan("a"), title: "Replacement" });
  assert.deepEqual(changed.tasks.map(task => task.stale), [true, true, true, true]);
  assert.deepEqual(changed.tasks[3].waitingOn, ["b", "c"]);
  const blocked = await apply({ ...declare("a"), status: "blocked", reason: "Decision" });
  assert.deepEqual(blocked.tasks[3].blockerPaths, [["d", "b", "a"]]);
  const { book } = await api.read(scope, context);
  assert.equal(project(book)[1].tasks[0].review.result, "accept");
});

test("caller account and live permissions must both match; never expose SDK errors", async t => {
  const { context, write, api } = fixture(t);
  const denied = { ok: false, code: "denied" };
  assert.deepEqual(await api.read({ ...scope, hostId: "wrong" }, context), denied);
  assert.deepEqual(await api.read({ ...scope, accountId: "wrong" }, context), denied);
  for (const origin of [{ agentId: "a" }, { scheduleId: "s" }]) {
    assert.deepEqual(await api.read(scope, { ...context, origin }), denied);
  }
  const account = context.account;
  for (const patch of [{ service: true }, { id: "other" }, { permissions: ["daemon.manage"] },
    { permissions: ["workspace.read", "workspace.write"] }]) {
    context.paseo.access.status = async () => ({ currentAccount: account });
    assert.deepEqual(await api.read(scope, { ...context, account: { ...account, ...patch } }), denied);
    context.paseo.access.status = async () => ({ currentAccount: { ...account, ...patch } });
    assert.deepEqual(await api.read(scope, context), denied);
    assert.deepEqual(await write(create), denied);
  }
  context.paseo.access.status = async () =>
    ({ currentAccount: { ...account, permissions: ["daemon.manage", "workspace.read"] } });
  assert.equal((await api.read(scope, context)).ok, true);
  assert.deepEqual(await write(create), denied);
  context.paseo.access.status = async () => { throw Error("private diagnostic"); };
  assert.deepEqual(await api.read(scope, context), denied);
});

const owner = { agentId: "agent", workspaceId: "ws" };
const link = { kind: "assign", goalId: "g", taskId: "a", owner };
const track = { ...create, kind: "track", taskId: "a", title: "First step", owner };

test("unchanged owner and empty unlink cannot invalidate accepted work; hidden links can still be removed", async t => {
  const { apply, write, api, context } = fixture(t);
  const unlink = { ...link, owner: null };
  await apply(create, plan("a"), link, declare("a"), check("a"), review("a"),
    plan("b", ["a"]), declare("b"), check("b"), review("b"));
  const accepted = await api.read(scope, context);
  assert.deepEqual(await write(link), { ok: false, code: "invalid" });
  assert.deepEqual(await api.read(scope, context), accepted);
  context.paseo.agents.list = async () => ({ entries: [] });
  const hidden = await api.read(scope, context);
  assert.equal(hidden.book.events[2].change.owner, null);
  assert.deepEqual(project(hidden.book)[0].tasks.map(t => t.review.result), ["accept", "accept"]);
  const goal = await apply(unlink);
  assert.deepEqual(goal.tasks.map(t => t.stale), [true, true]);
  const removed = await api.read(scope, context);
  assert.deepEqual(removed.unlinked, ["r10"]);
  assert.deepEqual(await write(unlink), { ok: false, code: "invalid" });
  assert.deepEqual(await api.read(scope, context), removed);
  assert.deepEqual(await api.write({ ...scope, expectedRevision: 10, requestId: "r10", change: unlink }, context), removed);
});

test("tracking commits and replays the full three-event request only, including after redaction", async t => {
  const { api, context, write } = fixture(t);
  const saved = await write(track);
  assert.equal(saved.ok, true);
  assert.equal(saved.book.revision, 3);
  assert.deepEqual(saved.book.events.map(e => e.change),
    [create, { ...plan("a"), title: "First step", reason: "Track session" }, link]);
  assert.deepEqual(saved.book.events.map(e => e.requestId), ["r0", "r0_plan", "r0_assign"]);
  assert.deepEqual(project(saved.book)[0].tasks[0].owner, owner);
  assert.deepEqual(await api.read(scope, context), saved);
  for (const [expectedRevision, { requestId, change }] of saved.book.events.entries()) {
    assert.deepEqual(await api.write({ ...scope, expectedRevision, requestId, change }, context),
      { ok: false, code: "invalid" });
  }
  const later = await api.write({ ...scope, expectedRevision: 3, requestId: "later", change: plan("b") }, context);
  assert.equal(later.book.revision, 4);
  assert.deepEqual(await write(track), later);
  context.paseo.agents.list = async () => ({ entries: [] });
  const masked = structuredClone(later);
  masked.book.events[2].change.owner = null;
  assert.deepEqual(await write(track), masked);
  for (const patch of [{ title: "Other" }, { owner: { ...owner, workspaceId: "other" } }, { target: "Other" }]) {
    assert.deepEqual(await write({ ...track, ...patch }), { ok: false, code: "invalid" });
  }
  assert.deepEqual(await api.write({ ...scope, expectedRevision: 4, requestId: "r0", change: track }, context),
    { ok: false, code: "invalid" });
  assert.deepEqual(await api.read(scope, context), masked);
});

test("historical repeated assignments still invalidate on full and redacted replay", async t => {
  const { apply, api, context, server } = fixture(t);
  await apply(create, plan("a"), link, declare("a"), check("a"), review("a"));
  const { book } = await api.read(scope, context);
  const request = { ...scope, requestId: "old", expectedRevision: book.revision, change: link };
  book.events.push({ requestId: "old", at: Date.now(), change: link });
  book.revision++;
  const db = new DatabaseSync(join(server.dataDir, "goals.sqlite"));
  try {
    db.prepare("UPDATE books SET payload = ?").run(JSON.stringify(book));
  } finally {
    db.close();
  }
  for (const masked of [false, true]) {
    if (masked) context.paseo.agents.list = async () => ({ entries: [] });
    const result = await api.read(scope, context);
    const [task] = project(result.book)[0].tasks;
    assert.equal(task.stale, true);
    assert.equal(task.review, null);
    assert.deepEqual(task.owner, masked ? null : owner);
    assert.deepEqual(await api.write(request, context), result);
  }
});

test("tracking refuses invisible, invalid and partial requests without creating a goal or step", async t => {
  const { api, context, write, agent } = fixture(t);
  const empty = await api.read(scope, context);
  const list = context.paseo.agents.list;
  for (const entries of [[], [{ agent }, { agent }], [{ agent: { ...agent, workspaceId: "wrong" } }]]) {
    context.paseo.agents.list = async () => ({ entries });
    assert.deepEqual(await write(track), { ok: false, code: "owner" });
  }
  context.paseo.agents.list = list;
  agent.status = "closed";
  assert.deepEqual(await write(track), { ok: false, code: "owner" });
  agent.status = "idle";
  for (const patch of [{ owner: null }, { title: "" }, { acceptance: " " }, { extra: 1 }]) {
    assert.deepEqual(await write({ ...track, ...patch }), { ok: false, code: "invalid" });
  }
  assert.deepEqual(await api.read(scope, context), empty);
  const prefix = await write(create);
  assert.deepEqual(await write(track), { ok: false, code: "invalid" });
  assert.deepEqual(await api.read(scope, context), prefix);
});

test("assignment validates visible active agent, exact workspace, and live access after lookup", async t => {
  const { apply, context, agent, workspace, write } = fixture(t);
  const owner = { agentId: "agent", workspaceId: "ws" };
  const assign = { kind: "assign", goalId: "g", taskId: "a", owner };
  await apply(create, plan("a"));
  for (const patch of [{ id: "other" }, { workspaceId: "other" }, { archivedAt: "now" },
    { internal: true }, { status: "closed" }]) {
    context.paseo.agents.ref = () => ({ refresh: async () => ({ agent: { ...agent, ...patch } }) });
    assert.deepEqual(await write(assign), { ok: false, code: "owner" });
  }
  context.paseo.agents.ref = () => ({ refresh: async () => ({ agent }) });
  workspace.archivingAt = "now";
  assert.deepEqual(await write(assign), { ok: false, code: "owner" });
  workspace.archivingAt = null;
  const goal = await apply(assign);
  assert.deepEqual(goal.tasks[0].owner, owner);
  await apply({ ...assign, owner: null });
  context.paseo.workspaces.ref = () => ({ refresh: async () => {
    context.account.permissions = [];
    return workspace;
  } });
  assert.deepEqual(await write(assign), { ok: false, code: "denied" });
});

test("exact assignment replay survives closure, archive and lost visibility without adding links", async t => {
  const { api, context, agent, apply, write } = fixture(t);
  const owner = { agentId: agent.id, workspaceId: agent.workspaceId };
  const change = { kind: "assign", goalId: "g", taskId: "a", owner };
  const original = { ...scope, expectedRevision: 2, requestId: "r2", change };
  await apply(create, plan("a"), change, plan("b"));
  const saved = await api.read(scope, context);
  agent.status = "closed";
  assert.deepEqual(await api.write(original, context), saved);
  assert.deepEqual(await write(change), { ok: false, code: "owner" });
  agent.archivedAt = "now";
  const masked = structuredClone(saved);
  masked.book.events[2].change.owner = null;
  assert.deepEqual(await api.write(original, context), masked);
  context.paseo.agents.ref = () => ({ refresh: async () => null });
  context.paseo.agents.list = async () => ({ entries: [] });
  assert.deepEqual(await api.write(original, context), masked);
  assert.deepEqual(await write(change), { ok: false, code: "owner" });
  for (const patch of [{ expectedRevision: 4 }, { change: { ...change, taskId: "b" } }]) {
    assert.deepEqual(await api.write({ ...original, ...patch }, context), { ok: false, code: "invalid" });
  }
  assert.deepEqual(await api.read(scope, context), masked);
  context.paseo.agents.ref = () => ({ refresh: async () => {
    context.account.permissions = [];
    return null;
  } });
  assert.deepEqual(await api.write(original, context), { ok: false, code: "denied" });
});

test("failed final access check hides a committed write and reports an uncertain outcome", async t => {
  const { api, context, agent, apply, write } = fixture(t);
  await apply(create, plan("a"));
  const owner = { agentId: agent.id, workspaceId: agent.workspaceId };
  const change = { kind: "assign", goalId: "g", taskId: "a", owner };
  const status = context.paseo.access.status;
  const list = context.paseo.agents.list;
  context.paseo.agents.list = async () => {
    context.paseo.access.status = async () => { throw Error("private diagnostic"); };
    return list();
  };
  assert.deepEqual(await write(change), { ok: false, code: "unavailable" });
  assert.deepEqual(await api.read(scope, context), { ok: false, code: "denied" });
  context.paseo.agents.list = list;
  context.paseo.access.status = status;
  const saved = await api.read(scope, context);
  assert.equal(saved.book.revision, 3);
  assert.deepEqual(saved.book.events[2].change, change);
  assert.deepEqual(await write(change), saved);
});

test("scope hides every invisible assignment on read, write and retry, not in storage", async t => {
  const { api, context, agent, apply, write } = fixture(t);
  const owner = { agentId: agent.id, workspaceId: agent.workspaceId };
  const assign = { kind: "assign", goalId: "g", taskId: "a", owner };
  const queries = [];
  let visible = [agent];
  context.paseo.agents.list = async query => {
    queries.push(query);
    return { entries: visible.map(agent => ({ agent })) };
  };
  await apply(create, plan("a"));
  assert.equal(queries.length, 0);
  await apply(assign, { ...assign, owner: null }, assign);
  const full = await api.read(scope, context);
  assert.deepEqual(full.book.events[2].change.owner, owner);
  assert.deepEqual(full.book.events[4].change.owner, owner);
  const masked = structuredClone(full);
  masked.book.events[2].change.owner = masked.book.events[4].change.owner = null;
  for (visible of [[], [agent, agent], [agent, { ...agent, workspaceId: "other" }],
    [{ ...agent, workspaceId: "other" }], [{ ...agent, internal: true }],
    [{ ...agent, archivedAt: "now" }], [{ ...agent, status: "unknown" }]]) {
    assert.deepEqual(await api.read(scope, context), masked);
  }
  // A restart can close the linked session without removing its directory entry.
  visible = [{ ...agent, status: "closed" }];
  assert.deepEqual(await api.read(scope, context), full);
  visible = [];
  queries.length = 0;
  const changed = await write(plan("b"));
  assert.deepEqual(changed.book.events.slice(0, 5), masked.book.events);
  assert.equal(changed.book.revision, 6);
  assert.deepEqual(await write(plan("b")), changed);
  assert.deepEqual(await api.read(scope, context), changed);
  assert.deepEqual(queries, Array(3).fill({ scope: "active", includeBackground: true, page: { limit: 200 },
    sort: [{ key: "status_priority", direction: "asc" }, { key: "created_at", direction: "desc" }] }));
  visible = [agent];
  assert.deepEqual((await api.read(scope, context)).book.events.slice(0, 5), full.book.events);
  context.paseo.agents.list = async () => { throw Error("private diagnostic"); };
  assert.deepEqual(await api.read(scope, context), changed);
  context.paseo.agents.list = async () => {
    context.account.permissions = [];
    return { entries: [{ agent }] };
  };
  assert.deepEqual(await api.read(scope, context), { ok: false, code: "denied" });
});

test("malformed or unsupported storage is never reset, overwritten or echoed", async t => {
  const { api, apply, context, server, write } = fixture(t);
  await apply(create);
  const db = new DatabaseSync(join(server.dataDir, "goals.sqlite"));
  t.after(() => db.close());
  const saved = db.prepare("SELECT payload FROM books").get().payload;
  const unavailable = { ok: false, code: "unavailable" };
  const original = JSON.parse(saved);
  for (const payload of ["private!bad", JSON.stringify({ ...original, version: 2 }),
    JSON.stringify({ ...original, accountId: "other" }), JSON.stringify({ ...original, extra: 1 }),
    saved.replace('"create"', '"erase"'), saved.replace('"create"', '"revise"')]) {
    db.prepare("UPDATE books SET payload = ?").run(payload);
    assert.deepEqual(await api.read(scope, context), unavailable);
    assert.deepEqual(await write(plan("a")), unavailable);
    assert.equal(db.prepare("SELECT payload FROM books").get().payload, payload);
  }
  db.prepare("UPDATE books SET payload = ?").run(saved);
  db.exec("PRAGMA user_version=9");
  assert.deepEqual(await write(plan("a")), unavailable);
  assert.equal(db.prepare("SELECT payload FROM books").get().payload, saved);
});

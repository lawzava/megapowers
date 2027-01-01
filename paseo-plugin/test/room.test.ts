import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { observeHost } from "../client/directory.ts";
import { observeBook, roomAccess } from "../client/book.ts";
import { factoryLifetime } from "../client/lifetime.ts";
import * as books from "../client/book.ts";
import { canAssign, overview, prerequisites, progress, ownerOf, stateOf } from "../client/room.ts";
import { project } from "../shared/goals.ts";
import * as room from "../client/room.ts";

const scope = { hostId: "east", accountId: "operator" };
const create = { kind: "create", goalId: "g", target: "Invoice", acceptance: "Totals agree" };
const plan = (taskId, dependsOn = []) =>
  ({ kind: "plan", goalId: "g", taskId, title: taskId, dependsOn, reason: "Split" });
const status = (taskId, status) => ({ kind: "declare", goalId: "g", taskId, status,
  reason: status === "blocked" ? "Round up?" : null, artifact: status === "done" ? "r1" : null });
const book = (...edits) => ({ ...scope, version: 1, revision: edits.length,
  events: edits.map((change, i) => ({ change, at: i + 1, requestId: `r${i}` })) });

test("the largest real decision leads; trace branches once per affected step, not once per route", () => {
  const goals = project(book(create, plan("small"), status("small", "blocked"),
    plan("tax"), plan("PDF", ["tax"]), plan("credit", ["tax"]), plan("join", ["PDF", "credit"]),
    plan("layout"), status("layout", "working"), status("tax", "blocked"), status("PDF", "working"),
    { ...create, goalId: "other" }, { ...plan("tax"), goalId: "other" }));
  const room = overview(goals);
  assert.equal(room.focus.task.title, "tax");
  assert.equal(room.focus.task.reason, "Round up?");
  assert.deepEqual(room.paths.map(path => path.map(t => t.title)),
    [["tax", "PDF"], ["tax", "credit"], ["tax", "PDF", "join"]]);
  assert.deepEqual(room.moving.map(item => item.task.title), ["layout"]);
  assert.deepEqual(prerequisites(goals[0], "tax").map(t => t.title), ["small", "layout"]);
  assert.deepEqual(room.risks.map(item => item.task.title), ["small"]);
});

test("the rail includes the primary blocker exactly when search hides the focus panel", () => {
  const goals = project(book(create, plan("tax"), status("tax", "blocked")));
  const summary = overview(goals);
  assert.deepEqual(room.railSteps(summary, ""), []);
  assert.deepEqual(room.railSteps(summary, "nothing matches"), [summary.focus]);
  assert.deepEqual(room.railSteps(summary, ""), []);
  assert.deepEqual(room.railSteps(overview([]), "tax"), []);
});

test("Open brief pairs actual impact with acceptance and a separate actionable review", () => {
  const pass = taskId => ({ kind: "check", goalId: "g", taskId, artifact: "r1", result: "pass", evidence: "Totals agree" });
  const edits = [create, plan("tax"), status("tax", "blocked"),
    plan("PDF", ["tax"]), plan("credit", ["tax"]), plan("join", ["PDF", "credit"]),
    status("PDF", "done"), plan("report"), status("report", "done"), plan("format"), status("format", "done"),
    pass("format"), { ...pass("format"), kind: "review", result: "accept" }];
  const before = room.goalBrief(project(book(...edits)));
  assert.equal(before.focus.task.title, "tax");
  assert.equal(before.reason, "Round up?");
  assert.deepEqual(before.affected.map(step => step.title), ["PDF", "credit", "join"]);
  assert.equal(before.review, undefined);
  assert.equal(before.secondary.task.title, "report");
  assert.equal(before.nextEvidence, undefined, "do not duplicate the check already shown");
  assert.equal(before.counts.accepted, 1);
  assert.equal(before.counts.total, 6);
  const checked = [...edits, pass("report")];
  assert.equal(room.goalBrief(project(book(...checked))).review.task.title, "report");
  const changed = room.goalBrief(project(book(...checked, { ...create, kind: "revise", reason: "New scope", evidence: "Updated" })));
  assert.equal(changed.review, undefined);
  assert.equal(changed.counts.accepted, 0);
  assert.equal(changed.reason, undefined, "don't present a stale reason as a live decision");
  assert.equal(room.goalBrief([]).focus, undefined);
});

test("goal brief uses current failure evidence instead of an older completion note", () => {
  const done = [create, plan("tax"), { ...status("tax", "done"), reason: "Complete" }];
  const pass = { kind: "check", goalId: "g", taskId: "tax", artifact: "r1", result: "pass", evidence: "Checked" };
  const rejected = room.goalBrief(project(book(...done, pass, { ...pass, kind: "review", result: "reject", evidence: "Missing VAT" })));
  assert.equal(rejected.reason, "Missing VAT");
  assert.equal(rejected.review, undefined);
  assert.equal(room.goalBrief(project(book(...done, { ...pass, result: "fail", evidence: "Totals differ" }))).reason, "Totals differ");
});

test("Open selects the exact actionable step across goals before empty or completed goals", () => {
  const pass = { kind: "check", goalId: "g", taskId: "tax", artifact: "r1", result: "pass", evidence: "Checked" };
  const done = [plan("tax"), status("tax", "done")];
  const goals = [];
  function add(id, expectedTask, ...changes) {
    goals.push(project(book(...[create, ...changes].map(change => ({ ...change, goalId: id }))))[0]);
    const brief = room.goalBrief(goals);
    assert.equal(brief.goal.goalId, id);
    assert.equal(brief.task?.taskId, expectedTask);
    assert.equal(brief.counts.total, goals.at(-1).tasks.length);
  }
  add("accepted", undefined, ...done, pass, { ...pass, kind: "review", result: "accept" });
  add("empty", undefined);
  add("plan", "draft", plan("draft"), plan("pending", ["draft"]), status("pending", "working"));
  add("moving", "active", plan("later"), plan("active"), status("active", "working"));
  add("check", "tax", ...done);
  add("review", "tax", ...done, pass);
  add("stale", "old", plan("older"), plan("old"), status("old", "working"),
    { ...create, kind: "revise", reason: "Changed", evidence: "New scope" });
  add("blocked", "choice", plan("choice"), status("choice", "blocked"));
});

test("an active linked working step comes before older working reports, without treating any run as progress", () => {
  const owner = { workspaceId: "w", agentId: "active" };
  const goals = project(book(create, plan("old"), status("old", "working"), { ...create, goalId: "live" },
    { ...plan("run"), goalId: "live" }, { kind: "assign", goalId: "live", taskId: "run", owner },
    { ...status("run", "working"), goalId: "live" }));
  const row = { serverId: "east", workspaceId: "w", id: "active", state: "Running", status: "running" };
  const brief = room.goalBrief(goals, [row], "east");
  assert.equal(brief.task.taskId, "run");
  assert.equal(brief.counts.done, 0);
  assert.equal(room.goalBrief(goals, [row], "west").task.taskId, "old");
  assert.equal(room.goalBrief(goals, [{ ...row, state: "Error" }], "east").task.taskId, "old");
});

test("Open and the blocked step surface the highest-impact current failure before routine checks", () => {
  const check = (taskId, result, evidence) => ({ kind: "check", goalId: "g", taskId, artifact: "r1", result, evidence });
  const edits = [create, plan("choice"), status("choice", "blocked"), plan("routine"), status("routine", "done"),
    plan("small"), status("small", "done"), check("small", "fail", "Bad format"),
    plan("mail"), { ...status("mail", "done"), reason: "Reported complete" }, plan("receipt", ["mail"]),
    check("mail", "fail", "Email sent twice on retry")];
  const goals = project(book(...edits));
  const brief = room.goalBrief(goals);
  assert.equal(brief.reason, "Round up?");
  assert.equal(brief.secondary.task.title, "mail");
  assert.equal(brief.secondary.goal, goals[0]);
  assert.equal(room.failureEvidence(brief.secondary.task), "Email sent twice on retry");
  assert.equal(brief.nextEvidence.task.title, "routine");
  assert.equal(brief.nextEvidence.goal, goals[0]);
  const reviewed = room.goalBrief(project(book(...edits, check("routine", "pass", "Confirmed"))));
  assert.equal(reviewed.secondary.task.title, "mail");
  assert.equal(room.stateOf(reviewed.nextEvidence.task), "Needs review");
  assert.equal(room.independentFailure(goals[0], brief.task), brief.secondary.task);
  const rejected = project(book(...edits, check("mail", "pass", "Checked"),
    { ...check("mail", "reject", "Missing receipt"), kind: "review" }));
  assert.equal(room.failureEvidence(room.goalBrief(rejected).secondary.task), "Missing receipt");
  const revised = project(book(...edits, { ...create, kind: "revise", reason: "Changed", evidence: "New scope" }));
  assert.equal(room.goalBrief(revised).secondary, undefined);
  assert.equal(room.goalBrief(revised).nextEvidence, undefined);
  assert.equal(room.independentFailure(revised[0], revised[0].tasks[0]), undefined);
});

test("a failed prerequisite is not an independent sibling, and other goals link by identity", () => {
  const fail = { kind: "check", goalId: "g", taskId: "mail", artifact: "r1", result: "fail", evidence: "Mismatch" };
  const goals = project(book(create, plan("mail"), status("mail", "done"), fail,
    plan("via", ["mail"]), plan("choice", ["via"]), status("choice", "blocked"),
    { ...create, goalId: "other" }, { ...plan("mail"), goalId: "other" }, { ...status("mail", "done"), goalId: "other" },
    { ...fail, goalId: "other" }));
  assert.equal(room.independentFailure(goals[0], goals[0].tasks[2]), undefined);
  const brief = room.goalBrief(goals.reverse());
  assert.equal(brief.secondary.goal.goalId, "g");
  const failures = room.goalBrief([goals[0]]);
  assert.equal(failures.secondary, undefined, "don't repeat the primary failure");
});

test("failed, rejected and stale evidence do not count as clean progress or independent work", () => {
  const check = { kind: "check", goalId: "g", taskId: "a", artifact: "r1", result: "fail", evidence: "Gap" };
  const steps = [create, plan("a"), plan("b", ["a"]), status("a", "done"), status("b", "working")];
  const failed = project(book(...steps, check));
  assert.equal(overview(failed).focus.task.check.evidence, "Gap");
  assert.deepEqual(overview(failed).moving, []);
  assert.equal(progress(failed[0]).done, 0);
  const rejected = project(book(...steps, { ...check, result: "pass" }, { ...check, kind: "review", result: "reject" }));
  assert.match(stateOf(rejected[0].tasks[0]), /reject/i);
  assert.equal(progress(rejected[0]).done, 0);
  const stale = project(book(...steps, { ...create, kind: "revise", evidence: "New quote", reason: "Changed" }));
  assert.equal(overview(stale).risks.length, 2);
  assert.deepEqual(overview(stale).moving, []);
  assert.equal(progress(stale[0]).done, 0);
  const done = project(book(create, plan("a"), status("a", "done")));
  assert.equal(progress(done[0]).done, 1);
  assert.equal(overview(done).risks.length, 1);
  assert.equal(progress(project(book(create))[0]).total, 0);
});

test("a report, a passing check and operator acceptance are distinct progress counts", () => {
  const changes = [create, plan("a"), status("a", "done")];
  const pass = { kind: "check", goalId: "g", taskId: "a", artifact: "r1", result: "pass", evidence: "Totals agree" };
  const review = { ...pass, kind: "review", result: "accept" };
  const counts = (...events) => progress(project(book(...changes, ...events))[0]);
  assert.deepEqual(counts(), { total: 1, done: 1, checked: 0, accepted: 0 });
  assert.deepEqual(counts(pass), { total: 1, done: 1, checked: 1, accepted: 0 });
  assert.deepEqual(counts(pass, review), { total: 1, done: 1, checked: 1, accepted: 1 });
  assert.deepEqual(counts(pass, { ...review, result: "reject" }), { total: 1, done: 0, checked: 0, accepted: 0 });
  assert.deepEqual(counts(pass, review, { ...create, kind: "revise", reason: "Changed" }),
    { total: 1, done: 0, checked: 0, accepted: 0 });
});

test("search submit prefers exact titles over prefixes, related goals and evidence; no empty jump", () => {
  const goals = project(book({ ...create, target: "Invoice layout" }, plan("Layout review"), plan("Layout")));
  const steps = overview(goals).steps;
  assert.equal(room.bestMatch("  LAYOUT ", goals, steps), steps[1]);
  assert.equal(room.bestMatch("lay", goals, steps), steps[0]);
  assert.deepEqual(room.bestMatch("Invoice layout", goals, steps), { goal: goals[0] });
  assert.equal(room.bestMatch("Split", [], steps), steps[0]);
  assert.equal(room.bestMatch("nothing", [], []), undefined);
  assert.equal(room.bestMatch(" ", goals, []), undefined);
});

test("owner joins require the same host, workspace and agent; unscoped native requests remain visible", () => {
  const owner = { agentId: "a", workspaceId: "w" };
  const row = { serverId: "east", id: "a", workspaceId: "w", state: "Question", attention: true,
    pending: [{ key: "q", kind: "Question" }] };
  const rows = [{ ...row, serverId: "west" }, { ...row, workspaceId: "other" }, row];
  assert.equal(ownerOf(owner, "east", rows), row);
  assert.equal(ownerOf(owner, "east", rows.slice(0, 2)), undefined);
  assert.deepEqual(overview([], rows).native.map(item => item.row), rows);
});

test("Goals risks use each live request, never errors or legacy attention alone", () => {
  const error = { serverId: "east", state: "Error", attention: false };
  const question = { serverId: "west", state: "Question", attention: true,
    pending: [{ key: "q", kind: "Question" }, { key: "q2", kind: "Question" }] };
  const permission = { serverId: "east", state: "Permission", attention: true,
    pending: [{ key: "p", kind: "Permission" }] };
  const idle = { serverId: "east", state: "Idle", attention: false };
  assert.deepEqual(overview([], [error, idle, permission, question]).native.map(item => item.row),
    [question, question, permission]);
});

test("the owner picker excludes closed, unknown and foreign sessions without removing a visible link", () => {
  const active = { serverId: "east", workspaceId: "w", id: "agent", status: "running" };
  const closed = { ...active, status: "closed" };
  const owner = { workspaceId: "w", agentId: "agent" };
  assert.equal(ownerOf(owner, "east", [closed]), closed);
  assert.equal(canAssign(active, "east"), true);
  for (const other of [closed, { ...active, serverId: "west" }, { ...active, status: "future" },
    { ...active, worker: true }, { ...active, background: true }, { ...active, parentId: "parent" },
    { ...active, workspaceId: undefined }]) assert.equal(canAssign(other, "east"), false);
});

test("owner scope comes from the screen's live directory, never a service or fallback host", async t => {
  const account = { id: scope.accountId, permissions: ["workspace.read"], service: false };
  const client = {
    access: { status: async () => ({ currentAccount: account }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false },
      subscription: { subscriptionId: "s", closed: new Promise(() => {}), subscribe: () => () => {},
        release: async () => {} } }) },
  };
  let view;
  const watch = observeHost("east", () => client, next => { view = next; });
  t.after(watch.stop);
  await flush();
  assert.equal(roomAccess("east", view), undefined);
  account.permissions.push("daemon.manage", "workspace.write");
  account.service = true;
  watch.refresh();
  await flush();
  watch.refresh();
  await flush();
  assert.equal(roomAccess("east", view), undefined);
  account.service = false;
  watch.refresh();
  await flush();
  watch.refresh();
  await flush();
  assert.equal(roomAccess("west", view), undefined);
  const access = roomAccess("east", view);
  assert.deepEqual(access.scope, scope);
  account.id = "different";
  assert.equal(await access.check(), false);
  assert.equal(roomAccess("east", view), undefined);
});

function fixture(t) {
  const access = { scope, writable: true, current: () => true, check: async () => true };
  const saved = { book: book(), writes: [], states: [] };
  const rpc = {
    read: async input => {
      assert.deepEqual(input, scope);
      return { ok: true, book: saved.book };
    },
    write: async input => {
      saved.writes.push(input);
      saved.book = book(input.change);
      return { ok: true, book: saved.book };
    },
  };
  const store = observeBook(access, rpc, state => saved.states.push(state));
  t.after(store.stop);
  return { access, store, rpc, saved, latest: () => saved.states.at(-1) };
}
const request = { ...scope, change: create, requestId: "r0", expectedRevision: 0 };

const access = { scope, identity: "east/operator/read+write", writable: true, current: () => true, check: async () => true };
const decision = { kind: "decide", identity: access.identity, requestId: "unsent", revision: 3,
  goalId: "g", taskId: "tax", edited: true, fields: { reason: "Per invoice", ownerQuery: "" } };
const opening = [create, plan("tax"), status("tax", "blocked")];
test("prepare requires the exact fresh decision receipt and the same confirmed session and caller", () => {
  const row = { serverId: "east", id: "agent", workspaceId: "ws", status: "running", key: "session" };
  const view = { goals: access, rows: [row], current: () => true, scope: {}, observation: 7 };
  const link = { kind: "assign", goalId: "g", taskId: "tax", owner: { agentId: "agent", workspaceId: "ws" } };
  const edits = [create, plan("tax"), link, status("tax", "blocked")];
  const change = { kind: "decide", goalId: "g", taskId: "tax", reason: "Per invoice" };
  const request = { ...scope, expectedRevision: 4, requestId: "r4", change };
  const intent = { access, request, ownerKey: row.key };
  function state(...events) {
    const journal = book(...events);
    return { book: journal, goals: project(journal) };
  }
  const before = { access, snapshot: state(...edits) };
  assert.equal(books.decisionOwner(before, view, change), row);
  assert.equal(books.decisionOwner({ access, snapshot: { ...before.snapshot, error: "Previous save rejected" } },
    view, change), row);
  assert.equal(books.decisionOwner({ access, snapshot: state(...edits, plan("tax")) }, view, change), undefined);
  const saved = { ...state(...edits, change), receipt: "r4", directDecision: request };
  const resolve = (patch = {}, host = view, roomAccess = access) =>
    books.savedDecisionOwner({ access: roomAccess, snapshot: { ...saved, ...patch } }, host, intent);
  assert.equal(resolve(), row);
  for (const patch of [
    { directDecision: undefined }, { receipt: undefined }, { receipt: "other" }, { saving: true },
    { uncertain: request }, { warning: "offline" }, { error: "rejected" },
    { book: { ...saved.book, accountId: "other" } }, { book: { ...saved.book, hostId: "west" } },
    state(...edits, { ...change, reason: "different" }), state(...edits, change, plan("another")),
    state(create, plan("tax"), { ...link, owner: null }, status("tax", "blocked"), change),
  ]) assert.equal(resolve(patch), undefined);
  const reconnected = { ...access };
  assert.equal(resolve({}, { ...view, goals: reconnected }, reconnected), undefined);
  for (const patch of [{ key: "reused" }, { workspaceId: "moved" }, { id: "other" }])
    assert.equal(resolve({}, { ...view, rows: [{ ...row, ...patch }] }), undefined);
});

test("an existing linked worker with a pending approval is the recipient, not its parent", () => {
  const row = { serverId: "east", id: "child", workspaceId: "ws", status: "running", key: "child-session",
    parentId: "parent", worker: true, background: true, pending: [{ kind: "Permission" }] };
  const view = { goals: access, rows: [{ ...row, id: "parent", key: "parent-session" }, row], current: () => true,
    scope: {}, observation: 7 };
  const link = { kind: "assign", goalId: "g", taskId: "tax", owner: { agentId: "child", workspaceId: "ws" } };
  const journal = book(create, plan("tax"), link, status("tax", "blocked"));
  const room = { access, snapshot: { book: journal, goals: project(journal) } };
  assert.equal(books.decisionOwner(room, view, link), row);
  assert.equal(books.decisionOwner(room, { ...view, rows: [view.rows[0]] }, link), undefined);
});

test("only a direct write can prepare a message, never a recovered receipt", async t => {
  const change = { kind: "decide", goalId: "g", taskId: "tax", reason: "Per invoice" };
  const write = { ...scope, expectedRevision: 3, requestId: "r3", change };
  for (const direct of [true, false]) {
    const { saved, rpc, store, latest } = fixture(t);
    saved.book = book(...opening);
    await store.refresh();
    rpc.write = async () => {
      saved.book = book(...opening, change);
      if (!direct) throw Error("lost reply");
      return { ok: true, book: saved.book };
    };
    await store.save(write);
    await flush();
    assert.equal(latest().receipt, "r3");
    assert.equal(latest().directDecision, direct ? write : undefined);
    await store.refresh();
    assert.equal(latest().directDecision, undefined);
  }
});

function snapshot(...extra) {
  const current = book(...opening, ...extra);
  return { book: current, goals: project(current) };
}

test("a hidden sidebar does not let the command stack Factory above a draft", () => {
  const life = factoryLifetime();
  const opened = [];
  const launch = () => life.open(input => opened.push(input));
  const close = life.screen();
  launch();
  assert.deepEqual(opened, []);
  const hide = life.sidebar(null);
  launch();
  assert.equal(opened.length, 1, "a live route overrides a mounted background screen");
  hide();
  launch();
  assert.equal(opened.length, 1);
  close();
  launch();
  assert.equal(opened.length, 2);
  life.dispose();
});

test("the global command follows live sidebar routes per installation, not mounted screens", () => {
  const east = factoryLifetime(), west = factoryLifetime();
  const opened = [];
  const open = input => opened.push(input);
  const leave = east.sidebar("factory");
  const duplicate = east.sidebar("factory");
  east.open(open);
  duplicate();
  east.open(open);
  assert.deepEqual(opened, []);
  west.open(open);
  assert.deepEqual(opened, [{ screenId: "factory" }]);
  leave();
  east.sidebar(null);
  east.open(open);
  assert.deepEqual(opened, [{ screenId: "factory" }, { screenId: "factory" }]);
  east.dispose();
  east.open(open);
  assert.equal(opened.length, 2);
});

test("unmount recovery consumes one draft after renewed access without sending it or rebasing conflicts", async t => {
  const life = factoryLifetime();
  t.after(life.dispose);
  const unrelated = { ...create, goalId: "other" };
  for (const change of [unrelated, plan("other")]) {
    life.leave({ ...decision, requestId: "older" }, access, snapshot());
    life.leave(decision, access, snapshot());
    const calls = [];
    const renewed = { ...access, check: async () => { calls.push("authorize"); return true; } };
    let restored;
    const observer = observeBook(renewed, {
      read: async () => { calls.push("read"); return { ok: true, book: snapshot(change).book }; },
      write: async () => { calls.push("write"); return { ok: false, code: "invalid" }; },
    }, state => { restored = life.take(renewed, state); });
    t.after(observer.stop);
    await flush();
    assert.deepEqual(calls, ["authorize", "read", "authorize"]);
    assert.deepEqual(restored, { ...decision, revision: change === unrelated ? 4 : 3 });
    assert.equal(life.take(renewed, snapshot()), undefined);
  }
});

test("recovery rejects a replaced journal at the same revision and an already recorded request", t => {
  const life = factoryLifetime();
  t.after(life.dispose);
  for (const id of ["another-journal", decision.requestId]) {
    life.leave(decision, access, snapshot());
    const changed = snapshot();
    changed.book.events[2].requestId = id;
    assert.equal(life.take(access, changed), undefined);
  }
});

test("an authorization loss during the fresh read discards the slot before a later retry", async t => {
  const life = factoryLifetime();
  t.after(life.dispose);
  life.leave(decision, access, snapshot());
  let allowed = true;
  const renewed = { ...access, check: async () => allowed };
  const results = [];
  const observer = observeBook(renewed, {
    read: async () => { allowed = false; return { ok: true, book: snapshot().book }; },
  }, state => { results.push(life.take(renewed, state)); });
  t.after(observer.stop);
  await flush();
  assert.deepEqual(results, [undefined]);
  allowed = true;
  assert.equal(life.take(renewed, snapshot()), undefined);
});

test("recovery fails closed on identity, permissions, stale connection, missing book or revocation", t => {
  const life = factoryLifetime();
  t.after(life.dispose);
  for (const patch of [{ identity: "east/operator/different-permissions" }, { writable: false },
    { current: () => false }, { scope: { ...scope, hostId: "west" } }, { scope: { ...scope, accountId: "guest" } }]) {
    life.leave(decision, access, snapshot());
    life.authorize({ ...access, ...patch });
    assert.equal(life.take(access, snapshot()), undefined);
    life.leave(decision, access, snapshot());
    assert.equal(life.take({ ...access, ...patch }, snapshot()), undefined);
    assert.equal(life.take(access, snapshot()), undefined);
  }
  for (const patch of [{ book: undefined }, { goals: [] }, { book: book(create) }, { error: "denied" },
    { warning: "unavailable" }, { book: { ...snapshot().book, accountId: "guest" } },
    { book: { ...snapshot().book, hostId: "west" } }, { saving: true }, { uncertain: request }]) {
    life.leave(decision, access, snapshot());
    assert.equal(life.take(access, { ...snapshot(), ...patch }), undefined);
    assert.equal(life.take(access, snapshot()), undefined);
  }
  life.leave(decision, access, snapshot());
  life.clear();
  assert.equal(life.take(access, snapshot()), undefined);
  life.leave(decision, access, snapshot());
  life.dispose();
  life.leave(decision, access, snapshot());
  assert.equal(life.take(access, snapshot()), undefined);
});

test("session, proposal, untouched, submitted and uncertain drafts never survive unmount", t => {
  const life = factoryLifetime();
  t.after(life.dispose);
  for (const patch of [{ kind: "track" }, { kind: "assign" }, { proposal: { source: "reply" } },
    { sessionKey: "east-agent" }, { fields: { owner: { agentId: "jo", workspaceId: "w" } } },
    { fields: { ownerQuery: "private" } }, { edited: false }, { fields: { submitted: true } }]) {
    life.leave({ ...decision, ...patch }, access, snapshot());
    assert.equal(life.take(access, snapshot()), undefined);
  }
  for (const patch of [{ saving: true }, { uncertain: request }, { warning: "unavailable" },
    { receipt: decision.requestId }, { book: undefined }]) {
    life.leave(decision, access, { ...snapshot(), ...patch });
    assert.equal(life.take(access, snapshot()), undefined);
  }
  life.leave(decision, { ...access, current: () => false }, snapshot());
  assert.equal(life.take(access, snapshot()), undefined);
});

test("unmount recovery expires after two minutes even if the client slept through its timer", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const life = factoryLifetime();
  t.after(life.dispose);
  life.leave(decision, access, snapshot());
  t.mock.timers.setTime(121001);
  assert.equal(life.take(access, snapshot()), undefined);
  life.leave(decision, access, snapshot());
  t.mock.timers.tick(120000);
  assert.equal(life.take(access, snapshot()), undefined);
});

test("only unsent drafts advance past unrelated events on the same account", async t => {
  const { access, store, saved, latest } = fixture(t);
  access.identity = "original";
  await flush();
  const draft = { identity: access.identity, goalId: "g", revision: 1, requestId: "r2",
    fields: { title: "Payments ledger" } };
  const unrelated = { ...create, goalId: "refunds" };
  saved.book = book(create, unrelated);
  await store.refresh();
  const ready = books.refreshDraft(draft, access, latest());
  assert.deepEqual(ready, { ...draft, revision: 2 });
  assert.equal(ready.fields, draft.fields);
  for (const patch of [{ saving: true }, { uncertain: request }, { warning: "Disconnected" },
    { book: book(create, plan("a"), unrelated) }, { book: book() },
    { book: { ...saved.book, accountId: "different" } }]) {
    assert.equal(books.refreshDraft(draft, access, { ...latest(), ...patch }), draft);
  }
  for (const patch of [{ identity: "another" }, { writable: false }, { current: () => false }]) {
    assert.equal(books.refreshDraft(draft, { ...access, ...patch }, latest()), draft);
  }
  for (const patch of [{ fields: { submitted: true } }, { proposal: { source: "pinned" } }]) {
    const pinned = { ...draft, ...patch };
    assert.equal(books.refreshDraft(pinned, access, latest()), pinned);
  }
  assert.deepEqual(saved.writes, []);
  await store.save({ ...scope, requestId: ready.requestId, expectedRevision: ready.revision,
    change: { ...plan("a"), title: ready.fields.title } });
  assert.equal(saved.writes.length, 1);
  assert.equal(saved.writes[0].expectedRevision, 2);
});

test("only a definite stale rejection and fresh unrelated changes allow manual resubmission", async t => {
  const draft = { ...decision, fields: { ...decision.fields, submitted: true } };
  const input = { ...scope, expectedRevision: 3, requestId: draft.requestId,
    change: { kind: "decide", goalId: "g", taskId: "tax", reason: draft.fields.reason } };
  for (const outcome of ["stale", "lost", "retry", "same goal", "collision", "invalid"]) {
    const { store, rpc, saved, latest } = fixture(t);
    saved.book = book(...opening);
    await flush();
    const fresh = Promise.withResolvers();
    rpc.read = () => fresh.promise;
    rpc.write = async value => {
      saved.writes.push(value);
      if (outcome === "lost" || (outcome === "retry" && saved.writes.length === 1)) throw Error();
      return { ok: false, code: outcome === "invalid" ? "invalid" : "stale" };
    };
    await store.save(input);
    assert.equal(books.refreshDraft(draft, access, latest()), draft);
    if (outcome === "retry") await store.save(latest().uncertain);
    const newer = book(...opening, outcome === "same goal" ? plan("b") : { ...create, goalId: "other" });
    if (outcome === "collision") newer.events[3].requestId = input.requestId;
    fresh.resolve({ ok: true, book: newer });
    await store.refresh();
    assert.equal(latest().book.revision, 4);
    assert.equal(saved.writes.length, outcome === "retry" ? 2 : 1);
    const ready = books.refreshDraft(draft, access, latest());
    if (outcome !== "stale") {
      assert.equal(ready, draft, outcome);
      continue;
    }
    assert.equal(ready.revision, 4);
    assert.equal(ready.fields.reason, "Per invoice");
    assert.ok(!ready.fields.submitted);
    for (const patch of [{ proposal: { source: "pinned" } }, { requestId: "different" }]) {
      const pinned = { ...draft, ...patch };
      assert.equal(books.refreshDraft(pinned, access, latest()), pinned);
    }
    rpc.write = async value => {
      saved.writes.push(value);
      return { ok: true, book: { ...newer, revision: 5, events: [...newer.events,
        { requestId: value.requestId, at: 5, change: value.change }] } };
    };
    await store.save({ ...input, expectedRevision: ready.revision });
    assert.equal(latest().receipt, input.requestId);
    assert.equal(saved.writes.length, 2);
  }
});

test("tracking distinguishes a recorded goal and step with a masked owner from a full receipt or conflict", async t => {
  const owner = { agentId: "jo", workspaceId: "w" };
  const change = { ...create, kind: "track", taskId: "a", title: "Tax", owner };
  const first = { ...plan("a"), title: "Tax", reason: "Track session" };
  const link = { kind: "assign", goalId: "g", taskId: "a", owner };
  const input = { ...request, change };
  const complete = book(create, first, link, plan("b"));
  complete.events[1].at = complete.events[2].at = complete.events[0].at;
  complete.events[1].requestId = "r0_plan";
  complete.events[2].requestId = "r0_assign";
  for (const lost of [false, true]) {
    for (const issue of ["none", "prefix", "owner", "hidden", "title", "id", "independent",
      "unlink", "masked title", "masked acceptance", "masked id", "masked independent", "masked task"]) {
      const { store, rpc, saved, latest } = fixture(t);
      await flush();
      const unlinked = issue === "unlink" ? ["r0_assign"] : [];
      rpc.read = async () => ({ ok: true, book: saved.book, unlinked });
      rpc.write = async input => {
        saved.writes.push(input);
        const result = saved.book = structuredClone(complete);
        if (issue === "prefix") saved.book = book(create);
        if (issue === "owner") result.events[2].change.owner.workspaceId = "different";
        if (issue === "hidden" || issue === "unlink" || issue.startsWith("masked")) result.events[2].change.owner = null;
        if (issue.endsWith("title")) result.events[1].change.title = "Different";
        if (issue.endsWith("acceptance")) result.events[0].change.acceptance = "Different";
        if (issue.endsWith("id")) result.events[1].requestId = "another";
        if (issue.endsWith("independent")) result.events[2].at = 3;
        if (issue.endsWith("task")) result.events[2].change.taskId = result.events[1].change.taskId = "other";
        if (lost) throw Error();
        return { ok: true, book: saved.book, unlinked };
      };
      await store.save(input);
      await flush();
      assert.deepEqual(saved.writes, [input]);
      assert.equal(latest().receipt, issue === "none" ? "r0" : undefined);
      assert.equal(latest().recordedLink, issue === "hidden" ? "r0" : undefined, issue);
      if (issue !== "none" && issue !== "hidden") assert.ok(latest().error);
      else assert.equal(latest().error, undefined);
    }
  }
});

test("a direct masked assignment acknowledges the write, never a different owner or an unlink", async t => {
  const owner = { agentId: "jo", workspaceId: "w" };
  const change = { kind: "assign", goalId: "g", taskId: "a", owner };
  for (const issue of ["hidden", "different", "unlink", "expected unlink", "different step"]) {
    const { store, rpc, saved, latest } = fixture(t);
    saved.book = book(create, plan("a"), plan("b"));
    await flush();
    rpc.write = async () => ({ ok: true, book: book(create, plan("a"), plan("b"),
      { ...change, taskId: issue === "different step" ? "b" : "a",
        owner: issue === "different" ? { ...owner, agentId: "another" } : null }),
      unlinked: issue === "unlink" ? ["r3"] : [] });
    await store.save({ ...scope, expectedRevision: 3, requestId: "r3",
      change: issue === "expected unlink" ? { ...change, owner: null } : change });
    assert.equal(latest().receipt, undefined);
    assert.equal(latest().recordedLink, issue === "hidden" ? "r3" : undefined, issue);
    if (issue !== "hidden") assert.ok(latest().error);
  }
});

test("a standalone create cannot claim a tracking receipt with the same request ID", async t => {
  const { store, saved, latest, rpc } = fixture(t);
  await flush();
  rpc.write = async () => {
    saved.book = book(create, { ...plan("a"), reason: "Track session" },
      { kind: "assign", goalId: "g", taskId: "a", owner: { agentId: "jo", workspaceId: "w" } });
    saved.book.events[1].requestId = "r0_plan";
    saved.book.events[2].requestId = "r0_assign";
    saved.book.events.forEach(e => e.at = 1);
    throw Error();
  };
  await store.save(request);
  await flush();
  assert.equal(latest().receipt, undefined);
  assert.match(latest().error, /newer/i);
});

test("owner selection distinguishes hidden links from actual unlinks without changing replay", () => {
  const owner = { agentId: "jo", workspaceId: "w" };
  const link = { kind: "assign", goalId: "g", taskId: "a", owner };
  const [unlinked] = project(book(create, plan("a")));
  const [linked] = project(book(create, plan("a"), link));
  const [masked] = project(book(create, plan("a"), { ...link, owner: null }));
  assert.equal(books.currentOwner(unlinked, "a"), null);
  assert.deepEqual(books.currentOwner(linked, "a"), owner);
  assert.equal(books.currentOwner(masked, "a"), undefined);
  assert.equal(books.currentOwner(masked, "a", ["r2"]), null);
});

test("session evidence includes only current links to the visible host, agent and workspace", () => {
  const row = { serverId: "east", workspaceId: "w", id: "jo" };
  const owner = { workspaceId: "w", agentId: "jo" };
  const link = { kind: "assign", goalId: "g", taskId: "a", owner };
  const journal = book(create, plan("a"), link, plan("b"), { ...link, taskId: "b" }, { ...link, owner: null });
  const snapshot = { book: journal, goals: project(journal) };
  assert.deepEqual(books.sessionLinks(snapshot, row).map(({ task }) => task.title), ["b"]);
  for (const patch of [{ serverId: "west" }, { workspaceId: "x" }, { id: "other" }]) {
    assert.deepEqual(books.sessionLinks(snapshot, { ...row, ...patch }), []);
  }
  assert.deepEqual(books.sessionLinks({ ...snapshot, warning: "unavailable" }, row), []);
});

test("live assignment hints need the same observation, account, visible owner and fresh book", () => {
  const row = { serverId: "east", workspaceId: "w", id: "jo" };
  const owner = { workspaceId: "w", agentId: "jo" };
  const journal = book(create, plan("a"), { kind: "assign", goalId: "g", taskId: "a", owner });
  const snapshot = { book: journal, goals: project(journal) };
  const room = { access, snapshot };
  const view = { goals: access, rows: [row], current: () => true };
  assert.equal(books.currentLinks(room, view, row)[0].task.title, "a");
  for (const patch of [{ goals: { ...access } }, { rows: [] }, { current: () => false }, { goals: undefined }]) {
    assert.deepEqual(books.currentLinks(room, { ...view, ...patch }, row), []);
  }
  for (const patch of [{ warning: "unavailable" }, { uncertain: {} }, { saving: true },
    { book: { ...journal, accountId: "other" } }, { book: { ...journal, hostId: "west" } }]) {
    assert.deepEqual(books.currentLinks({ access, snapshot: { ...snapshot, ...patch } }, view, row), []);
  }
  assert.deepEqual(books.currentLinks(null, view, row), []);
});

test("assignment shows the failure holding most work before a working step, but a block still leads", () => {
  const row = { serverId: "east", workspaceId: "w", id: "jo" };
  const view = { goals: access, rows: [row], current: () => true };
  const link = taskId => ({ kind: "assign", goalId: "g", taskId, owner: { workspaceId: "w", agentId: "jo" } });
  const check = { kind: "check", goalId: "g", taskId: "tax", artifact: "r1", result: "fail", evidence: "Totals differ" };
  const edits = [create, plan("layout"), link("layout"), status("layout", "working"),
    plan("tax"), link("tax"), status("tax", "done"), check, plan("totals", ["tax"])];
  const lead = () => {
    const journal = book(...edits);
    return books.pendingStep({ access, snapshot: { book: journal, goals: project(journal) } }, view, row);
  };
  assert.equal(lead().task.title, "tax");
  const pass = { ...check, taskId: "pdf", result: "pass" };
  edits.push(plan("pdf"), link("pdf"), status("pdf", "done"), pass,
    { ...pass, kind: "review", result: "reject" }, plan("print", ["pdf"]), plan("send", ["pdf"]));
  assert.equal(lead().task.title, "pdf");
  assert.equal(lead().held, 2);
  edits.push(plan("credit"), link("credit"), status("credit", "blocked"));
  assert.equal(lead().task.title, "credit");
});

test("rush chooses the largest linked block, counts a diamond once and keeps Next independent", () => {
  const rows = ["small", "large", "waiting", "other", "x", "y"].map(id =>
    ({ id, serverId: "east", workspaceId: "w" }));
  const pending = rows.map(row => ({ row, request: { kind: "Permission" }, key: row.id }));
  const link = (taskId, agentId) => ({ kind: "assign", goalId: "g", taskId, owner: { workspaceId: "w", agentId } });
  const journal = book(create,
    plan("one"), link("one", "small"), status("one", "blocked"), plan("receipt", ["one"]),
    plan("minor"), link("minor", "large"), status("minor", "blocked"),
    plan("rounding"), link("rounding", "large"), status("rounding", "blocked"),
    plan("PDF", ["rounding"]), link("PDF", "waiting"), plan("ledger", ["rounding"]),
    plan("totals", ["PDF", "ledger"]), link("totals", "other"),
    { ...create, goalId: "another" }, { ...plan("rounding"), goalId: "another" },
    { ...status("rounding", "blocked"), goalId: "another" }, { ...plan("duplicate", ["rounding"]), goalId: "another" });
  const snapshot = { book: journal, goals: project(journal) };
  const room = { access, snapshot };
  const view = { goals: access, rows, current: () => true };
  const views = new Map([["east", view]]);
  const hit = books.rushRequest(room, views, pending);
  assert.equal(hit.item.row.id, "large");
  assert.equal(hit.task.title, "rounding");
  assert.equal(hit.goal.target, "Invoice");
  assert.equal(hit.held, 3);
  assert.equal(hit.extra, 1);
  assert.equal(pending[0].row.id, "small");
  assert.equal(books.pendingStep(room, view, rows[0]).held, 1);
  const waiting = books.pendingStep(room, view, rows[2]);
  assert.equal(waiting.prerequisite, "rounding");
  assert.equal(waiting.held, 0, "an intermediate step on a blocker path is not a blocker");
  assert.equal(books.pendingStep(room, view, rows[3]).prerequisite, "PDF +1");
  for (const patch of [{ saving: true }, { uncertain: {} }, { warning: "unavailable" }]) {
    assert.equal(books.rushRequest({ access, snapshot: { ...snapshot, ...patch } }, views, pending), undefined);
  }
  for (const patch of [{ serverId: "west" }, { workspaceId: "other" }, { id: "worker", parentId: "large" }]) {
    const changed = { ...rows[1], ...patch };
    assert.equal(books.pendingStep(room, { ...view, rows: [changed] }, changed), undefined);
  }
});

test("New goal can add, change or remove a leader without losing edits or downgrading a stale link", () => {
  const row = { serverId: "east", key: "original", id: "jo", workspaceId: "w", status: "idle" };
  const owner = { agentId: "jo", workspaceId: "w" };
  const draft = { kind: "create", revision: 6, identity: "scope", requestId: "keep",
    fields: { target: "Invoice", acceptance: "Totals agree", title: "", ownerQuery: "" } };
  const search = books.editDraft(draft, { ownerQuery: "sales" });
  assert.equal(search.kind, "create");
  assert.equal(search.fields.owner, undefined);
  assert.equal(books.goalSetup(search).picking, true);
  const linked = books.editDraft(search, { owner, leaderKey: row.key, ownerQuery: "" });
  assert.equal(books.goalSetup(linked).picking, false);
  assert.equal(books.goalSetup(books.editDraft(linked, { ownerQuery: "another" })).picking, true);
  const edited = books.editDraft(linked, { target: "Paid invoice" });
  assert.equal(edited.kind, "track");
  assert.equal(edited.fields.title, "Paid invoice");
  assert.equal(edited.fields.acceptance, "Totals agree");
  assert.equal(edited.identity, "scope");
  assert.equal(edited.requestId, "keep");
  assert.equal(edited.revision, 6);
  assert.equal(books.trackingOwner(edited, "east", [row]), row);
  for (const patch of [{ serverId: "other" }, { key: "reused" }, { workspaceId: "different" },
    { status: "archived" }, { worker: true }, { parentId: "parent" }, { background: true }]) {
    assert.equal(books.trackingOwner(edited, "east", [{ ...row, ...patch }]), undefined);
  }
  const changed = books.editDraft(edited, { owner: { ...owner, agentId: "kai" }, leaderKey: "new" });
  assert.equal(books.trackingOwner(changed, "east", [row]), undefined);
  const removed = books.editDraft(changed, { owner: undefined, leaderKey: undefined });
  assert.equal(removed.kind, "create");
  assert.equal(removed.fields.target, "Paid invoice");
  assert.equal(removed.fields.acceptance, "Totals agree");
  const session = { ...linked, sessionKey: row.key, fields: { ...linked.fields, leaderKey: undefined } };
  assert.equal(books.goalSetup(session), undefined);
  assert.equal(books.editDraft(session, { target: "New outcome" }).fields.title, "Invoice");
  assert.equal(books.trackingOwner(session, "east", [row]), row);
});

test("disabled tracking and assignment explain the missing fields or owner change", () => {
  const owner = { agentId: "jo", workspaceId: "w" };
  const fields = { target: "Invoice", title: "Check tax", acceptance: " " };
  const hint = patch => books.linkHint({ kind: "track", fields: { ...fields, ...patch } });
  assert.match(hint({}), /acceptance criteria/i);
  assert.match(hint({ target: "" }), /outcome/i);
  assert.match(hint({ title: "\n" }), /first step/i);
  assert.match(hint({ acceptance: "Check\u0001tax" }), /plain text/i);
  const assign = (selected, current) => books.linkHint({ kind: "assign", fields: { owner: selected } }, current);
  assert.match(assign(null, null), /choose.*session/i);
  assert.doesNotMatch(assign(null, null), /unlink|remove link/i);
  assert.match(assign(owner, { ...owner }), /different session/i);
  assert.match(assign(undefined, undefined), /choose.*session/i);
  assert.match(assign(undefined, undefined), /unlink.*hidden/i);
  assert.match(assign({ ...owner, workspaceId: " " }, null), /choose.*session/i);
});

test("reconnect reconciles the original in-flight write without replay, even after a failed check", async t => {
  const { access, store, rpc, saved } = fixture(t);
  await flush();
  const reply = Promise.withResolvers();
  rpc.write = async input => { saved.writes.push(input); return reply.promise; };
  const saving = store.save(request);
  await flush();
  store.stop();
  const pending = store.pending();
  assert.equal(pending, request);
  reply.resolve({ ok: true, book: book(create) });
  await saving;
  let latest;
  let authorized = false;
  const resumed = observeBook({ ...access, check: async () => authorized }, rpc, s => latest = s, pending);
  t.after(resumed.stop);
  await flush();
  assert.equal(latest.book, undefined);
  assert.equal(latest.uncertain, undefined);
  authorized = true;
  await resumed.refresh();
  assert.equal(latest.uncertain, request);
  saved.book = book(create);
  await resumed.refresh();
  assert.equal(latest.receipt, request.requestId);
  assert.equal(resumed.pending(), undefined);
  assert.deepEqual(saved.writes, [request]);
});

test("abandon forgets the uncertain request, not the book, and never retries", async t => {
  const { store, rpc, latest } = fixture(t);
  await flush();
  let sent = 0;
  rpc.write = async () => { sent++; throw Error(); };
  await store.save(request);
  await flush();
  store.abandon();
  await store.refresh();
  assert.equal(latest().book.revision, 0);
  assert.equal(latest().uncertain, undefined);
  assert.equal(sent, 1);
});

test("never reconcile a request for another host, caller or a read-only account", async t => {
  for (const change of [{ hostId: "west" }, { accountId: "another" }, { writable: false }]) {
    const { writable = true, ...caller } = change;
    const access = { scope: { ...scope, ...caller }, writable, current: () => true, check: async () => true };
    let latest;
    const watcher = observeBook(access, { read: async () => ({ ok: true, book: { ...book(), ...caller } }) },
      state => latest = state, request);
    t.after(watcher.stop);
    await flush();
    assert.equal(latest.book.revision, 0);
    assert.equal(watcher.pending(), undefined);
    assert.equal(latest.uncertain, undefined);
  }
});

test("a redacted assignment after a lost reply confirms only that a request was recorded", async t => {
  const { access, rpc, saved } = fixture(t);
  const change = { kind: "assign", goalId: "g", taskId: "a", owner: { agentId: "jo", workspaceId: "w" } };
  saved.book = book(create, plan("a"), { ...change, owner: null });
  let latest;
  const watcher = observeBook(access, rpc, next => latest = next,
    { ...scope, expectedRevision: 2, requestId: "r2", change });
  t.after(watcher.stop);
  await flush();
  assert.match(latest.error, /request recorded.*not visible/i);
  assert.match(room.draftNotice(true, latest.error, 3), /request recorded.*Revision changed to 3/i);
  assert.equal(room.draftNotice(true, latest.error), latest.error);
  assert.equal(room.draftNotice(undefined, latest.error), undefined);
  assert.match(room.draftNotice(undefined, latest.error, 4), /^Revision changed to 4/);
  assert.equal(latest.receipt, undefined);
  assert.equal(latest.recordedLink, undefined);
  assert.equal(watcher.pending(), undefined);
  assert.equal(saved.writes.length, 0);
});

test("manual refresh joins a fresh read already in flight", async t => {
  const { store, rpc } = fixture(t);
  await flush();
  const reply = Promise.withResolvers();
  rpc.read = () => reply.promise;
  const poll = store.refresh();
  const manual = store.refresh();
  reply.resolve({ ok: true, book: book(create) });
  await poll;
  assert.equal((await manual)?.book.revision, 1);
});

test("independent activity requires a running local owner; failures lead goal lines", () => {
  const goals = project(book(create, plan("a"), status("a", "working"), plan("b")));
  const [a, b] = goals[0].tasks;
  const row = { serverId: "east", workspaceId: "w", id: "jo", state: "Running", status: "running" };
  a.owner = b.owner = { workspaceId: "w", agentId: "jo" };
  for (const change of [{ state: "Error" }, { state: "Closed" }, { attention: true }, { serverId: "west" }]) {
    assert.deepEqual(overview(goals, [{ ...row, ...change }], "east").observed, []);
  }
  assert.deepEqual(overview(goals, [row], "east").observed.map(x => x.task), [a, b]);
  const closed = { ...row, state: "Closed", status: "closed" };
  assert.deepEqual(overview(goals, [closed], "east").moving.map(x => x.task), [a]);
  b.check = { result: "fail" };
  assert.equal(room.goalLead(goals[0]), b);
  b.check = { result: "pass" };
  b.review = { result: "reject" };
  assert.equal(room.goalLead(goals[0]), b);
});

test("a form stays pinned to its opening revision, never rebased on a newer read", async t => {
  const { store, saved, latest } = fixture(t);
  await flush();
  saved.book = book(create);
  await store.refresh();
  assert.equal(latest().book.revision, 1);
  await store.save(request);
  await store.save({ ...request, expectedRevision: 1, accountId: "other" });
  assert.equal(saved.writes.length, 0);
});

test("late reads cannot replace a write, and a double press submits once", async t => {
  const { store, saved, latest, rpc } = fixture(t);
  await flush();
  const gate = Promise.withResolvers();
  rpc.read = () => gate.promise;
  const reading = store.refresh();
  await flush();
  await Promise.all([store.save(request), store.save(request)]);
  gate.resolve({ ok: true, book: book() });
  await reading;
  assert.deepEqual(saved.writes, [request]);
  assert.equal(latest().book.revision, 1);
  assert.equal(latest().receipt, "r0");
});

test("lost acknowledgement reconciles by request ID at the original position, without automatic replay", async t => {
  const { store, saved, latest, rpc } = fixture(t);
  await flush();
  rpc.write = async input => {
    saved.writes.push(input);
    saved.book = book(create, plan("next"));
    throw Error("private");
  };
  await store.save(request);
  await flush();
  assert.deepEqual(saved.writes, [request]);
  assert.equal(latest().receipt, "r0");
  assert.equal(latest().book.revision, 2);
  assert.doesNotMatch(JSON.stringify(saved.states), /private/);
});

test("an uncertain save cannot claim a different event even if the request IDs collide", async t => {
  const { store, latest, saved, rpc } = fixture(t);
  await flush();
  rpc.write = async () => {
    saved.book = book({ ...create, target: "Different outcome" });
    throw Error("offline");
  };
  await store.save(request);
  await flush();
  assert.equal(latest().receipt, undefined);
  assert.match(latest().error, /newer/i);
});

test("an uncertain save retries only the original request and unlocks when rejected", async t => {
  const { store, latest, saved, rpc } = fixture(t);
  await flush();
  rpc.write = async input => {
    saved.writes.push(input);
    if (saved.writes.length === 1) throw Error("offline");
    return { ok: false, code: "limit" };
  };
  await store.save(request);
  await flush();
  assert.equal(latest().uncertain, request);
  await store.save({ ...request, requestId: "other" });
  assert.deepEqual(saved.writes, [request]);
  await store.save(latest().uncertain);
  assert.deepEqual(saved.writes, [request, request]);
  assert.equal(latest().receipt, undefined);
  assert.equal(latest().uncertain, undefined);
  assert.match(latest().error, /limit/i);
});

test("no receipt for a competing write; a rejected stale write refreshes but never replays", async t => {
  const { store, saved, latest, rpc } = fixture(t);
  await flush();
  rpc.write = async input => {
    saved.writes.push(input);
    saved.book = book(create);
    return { ok: false, code: "stale" };
  };
  await store.save({ ...request, requestId: "mine" });
  await flush();
  assert.equal(saved.writes.length, 1);
  assert.equal(latest().receipt, undefined);
  assert.equal(latest().book.revision, 1);
});

test("discard mismatched, disconnected and revoked replies, including a write already in flight", async t => {
  for (const reason of ["scope", "revoked", "stopped", "client"]) {
    const { store, saved, latest, access, rpc } = fixture(t);
    await flush();
    rpc.write = async () => {
      if (reason === "revoked") access.check = async () => false;
      if (reason === "client") access.current = () => false;
      if (reason === "stopped") store.stop();
      return { ok: true, book: { ...book(create), hostId: reason === "scope" ? "other" : "east" } };
    };
    await store.save(request);
    assert.ok(saved.states.every(state => !state.book?.events.length));
    if (reason !== "stopped") assert.equal(latest().book, undefined);
  }
});

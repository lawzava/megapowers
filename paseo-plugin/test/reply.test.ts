import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { goalControl } from "../server/control.ts";

const scope = { hostId: "host", accountId: "owner" };
const task = { goalId: "goal", taskId: "task" };
const owner = { agentId: "agent", workspaceId: "workspace" };
const target = { ...scope, ...task, owner, expectedRevision: 3 };
const compare = { ...target, mode: "compare", expectedText: "abc" };
const proposal = { ...target, mode: "proposal" };
const digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

async function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "factory-reply-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const api = goalControl({ host: { id: scope.hostId }, dataDir });
  const account = { id: scope.accountId, service: false,
    permissions: ["daemon.manage", "workspace.read", "workspace.write"] };
  const agent = { id: owner.agentId, workspaceId: owner.workspaceId, archivedAt: null, status: "idle",
    waitingOn: 0, pendingPermissions: [], activeTurn: null, createdAt: "first", updatedAt: "second",
    lastSettledTurnId: "turn" };
  const workspace = { id: owner.workspaceId, archivingAt: null };
  const last = { seqStart: 10, seqEnd: 10, turnId: "turn", item: { type: "assistant_message", text: "abc" } };
  const page = { agentId: agent.id, agent: structuredClone(agent), direction: "tail", projection: "projected",
    epoch: "e", startCursor: { epoch: "e", seq: 9 }, endCursor: { epoch: "e", seq: 10 },
    window: { minSeq: 1, maxSeq: 10, nextSeq: 11 }, gap: false, reset: false,
    staleCursor: false, hasOlder: true, hasNewer: false, error: null,
    entries: [{ seqStart: 9, seqEnd: 9, turnId: "older", item: { type: "user_message", text: "private" } }, last] };
  const queries = [];
  const timeline = { refetch: async query => { queries.push(query); return structuredClone(page); } };
  const context = {
    account: structuredClone(account), origin: {},
    paseo: {
      access: { status: async () => ({ currentAccount: account }) },
      agents: {
        list: async () => ({ entries: [{ agent }] }),
        ref: id => {
          assert.equal(id, owner.agentId);
          return { refresh: async () => ({ agent: structuredClone(agent) }), timeline };
        },
      },
      workspaces: { ref: id => {
        assert.equal(id, owner.workspaceId);
        return { refresh: async () => structuredClone(workspace) };
      } },
    },
  };
  const assign = { kind: "assign", ...task, owner };
  const write = (change, expectedRevision) => api.write({ ...scope, expectedRevision,
    requestId: `r${expectedRevision}`, change }, context);
  for (const [i, change] of [
    { kind: "create", goalId: task.goalId, target: "Ship", acceptance: "Tests" },
    { kind: "plan", ...task, title: "Work", reason: "Split", dependsOn: [] }, assign,
  ].entries()) assert.equal((await write(change, i)).ok, true);
  const reply = (input = compare) => api.reply(input, context);
  return { agent, workspace, page, last, queries, timeline, context, account, reply,
    read: () => api.read(scope, context), unassign: () => write({ ...assign, owner: null }, 3) };
}

test("exact fresh comparison returns only a host receipt, not a reply, prompt or delivery claim", async t => {
  const { reply, queries, last, read } = await fixture(t);
  const before = await read();
  const start = Date.now();
  const request = structuredClone(compare);
  const pending = reply(request);
  request.owner.agentId = "other";
  request.expectedText = "replaced";
  const result = await pending;
  assert.ok(result.checkedAt >= start && result.checkedAt <= Date.now());
  assert.deepEqual(result, { ok: true, mode: "compare", ...scope, ...task, owner, revision: 3,
    turnId: "turn", epoch: "e", seqEnd: 10, checkedAt: result.checkedAt, match: true,
    expectedSha256: digest, replySha256: digest });
  last.item.text = "abc\n";
  const mismatch = await reply();
  assert.deepEqual(mismatch, { ...result, checkedAt: mismatch.checkedAt, match: false,
    replySha256: "edeaaff3f1774ad2888673770c6d64097e391bc362d7d6fb34982ddf0efd18cb" });
  assert.deepEqual(queries, Array(2).fill({ direction: "tail", limit: 8 }));
  assert.deepEqual(await read(), before);
});

test("a proposal is only an attributed editable title; no automatic plan or extra output", async t => {
  const { reply, last, read } = await fixture(t);
  const before = await read();
  last.item.text = "factory-step: Check refunds";
  const result = await reply(proposal);
  assert.match(result.replySha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(result, { ok: true, mode: "proposal", ...scope, ...task, owner, revision: 3,
    turnId: "turn", epoch: "e", seqEnd: 10, checkedAt: result.checkedAt,
    replySha256: result.replySha256, title: "Check refunds" });
  for (last.item.text of [" factory-step: leading", "factory-step:", "factory-step:  title", "factory-step: x ",
    "factory-step: x\n", "factory-step: x\rtool", "factory-step: x\u2028y", "factory-step: x\tz",
    "factory-step: x\u202ey", "factory-step: " + "x".repeat(513), "factory-step: \ud800",
    "```factory-step: X```", '{"factory-step":"X"}', "factory-step: X\nfactory-step: Y"]) {
    assert.equal((await reply(proposal)).ok, false);
  }
  assert.deepEqual(await read(), before);
});

test("no timeline probe for malformed input, wrong binding, or missing access", async t => {
  const { reply, queries, context, account, workspace, unassign } = await fixture(t);
  for (const patch of [{ accountId: "b" }, { hostId: "b" }, { goalId: "b" }, { taskId: "b" },
    { owner: null }, { owner: { ...owner, agentId: "b" } }, { owner: { ...owner, workspaceId: "b" } },
    { expectedRevision: 2 }, { expectedRevision: undefined }, { expectedText: "\ud800" },
    { expectedText: "" }, { expectedText: "x".repeat(8193) }, { mode: "proposal" }, { run: true }]) {
    assert.equal((await reply({ ...compare, ...patch })).ok, false);
  }
  for (const origin of [{ agentId: "bot" }, { scheduleId: "timer" }]) {
    context.origin = origin;
    assert.deepEqual(await reply(), { ok: false, code: "denied" });
  }
  context.origin = {};
  for (const actor of [account, context.account]) {
    const saved = structuredClone(actor);
    for (const change of [{ id: "other" }, { service: true }, { permissions: ["workspace.read"] },
      { permissions: ["daemon.manage"] }]) {
      Object.assign(actor, change);
      assert.deepEqual(await reply(), { ok: false, code: "denied" });
      Object.assign(actor, saved);
    }
  }
  workspace.internal = true;
  assert.equal((await reply()).ok, false);
  workspace.internal = false;
  assert.equal((await unassign()).ok, true);
  assert.equal((await reply({ ...compare, expectedRevision: 4 })).ok, false);
  assert.deepEqual(queries, []);
});

test("reject unsettled snapshots and incomplete, contradictory or non-final tails without fallback", async t => {
  const { reply, page, agent, last, queries } = await fixture(t);
  for (const patch of [{ status: "running" }, { archivedAt: "now" }, { internal: true },
    { nextTurnPending: true }, { pendingPermissions: [{}] }, { activeTurn: {} }, { waitingOn: 1 },
    { waitingOn: undefined }, { providerUnavailable: true }, { lastError: "private" },
    { attentionReason: "error" }, { attentionReason: "permission" }, { lastSettledTurnId: null }]) {
    const before = { ...agent };
    Object.assign(agent, patch);
    assert.equal((await reply()).ok, false, JSON.stringify(patch));
    for (const key of Object.keys(patch)) delete agent[key];
    Object.assign(agent, before);
  }
  assert.deepEqual(queries, []);
  const original = structuredClone(page);
  const first = original.entries[0];
  for (const patch of [{ gap: true }, { staleCursor: true }, { hasNewer: true }, { reset: true },
    { error: "private" }, { agentId: "other" }, { agent: null }, { agent: { ...agent, workspaceId: "other" } },
    { agent: { ...agent, lastSettledTurnId: "other" } }, { agent: { ...agent, waitingOn: 1 } },
    { epoch: "" }, { direction: "before" }, { endCursor: { epoch: "other", seq: 10 } },
    { window: { ...page.window, maxSeq: 11 } }, { entries: [] }, { entries: [first, last, last] },
    { entries: [first, { ...last, turnId: "other" }] }, { entries: [first, { ...last, seqEnd: 9 }] },
    { entries: [first, { ...last, item: { type: "assistant_message", text: "x".repeat(8193) } }] },
    { entries: [{ ...last, seqStart: 9, seqEnd: 9 }, { ...last, item: { type: "error" } }] },
    { entries: [first, { ...last, item: { type: "tool_call", text: "abc" } }] }]) {
    Object.assign(page, original, patch);
    assert.equal((await reply()).ok, false, JSON.stringify(patch));
  }
});

test("never attest one fragment of an ambiguous turn or a page with a sequence hole", async t => {
  const { reply, page } = await fixture(t);
  page.entries[0].turnId = "turn";
  page.entries[0].item = { type: "assistant_message", text: "prefix" };
  assert.deepEqual(await reply(), { ok: false, code: "unsettled" });
  page.entries[0].turnId = "older";
  assert.equal((await reply()).match, true);
  page.startCursor.seq = page.entries[0].seqStart = page.entries[0].seqEnd = 8;
  assert.deepEqual(await reply(), { ok: false, code: "unsettled" });
});

for (const mode of ["compare", "proposal"]) {
  test(`${mode} rejects an eight-row tail with no proven start of the final turn`, async t => {
    const { page, last, reply } = await fixture(t);
    const request = mode === "compare" ? compare : proposal;
    if (mode === "proposal") last.item.text = "factory-step: Check refunds";
    page.startCursor.seq = 3;
    page.entries = Array.from({ length: 7 }, (_, i) => ({
      seqStart: i + 3, seqEnd: i + 3, turnId: "turn", item: { type: "reasoning", text: "Working" },
    }));
    page.entries.push(last);
    const unsettled = { ok: false, code: "unsettled" };
    assert.deepEqual(await reply(request), unsettled);
    // A user row can steer the same turn after an earlier answer or error.
    page.entries[0].item.type = "user_message";
    assert.deepEqual(await reply(request), unsettled);
    delete page.hasOlder;
    assert.deepEqual(await reply(request), unsettled);
    page.hasOlder = false;
    page.window.minSeq = 3;
    assert.deepEqual(await reply(request), unsettled);
    page.hasOlder = true;
    page.window.minSeq = 1;
    delete page.entries[0].turnId;
    assert.deepEqual(await reply(request), unsettled);
    page.entries[0].turnId = "older";
    assert.equal((await reply(request)).ok, true);
    page.entries[2].turnId = "other";
    assert.deepEqual(await reply(request), unsettled);
  });
}

test("full history establishes a turn start but does not excuse a prior answer or error", async t => {
  const { page, reply } = await fixture(t);
  const first = page.entries[0];
  page.hasOlder = false;
  first.turnId = "turn";
  assert.deepEqual(await reply(), { ok: false, code: "unsettled" });
  page.startCursor.seq = first.seqStart = 1;
  assert.equal((await reply()).match, true);
  for (const type of ["assistant_message", "error"]) {
    first.item.type = type;
    assert.deepEqual(await reply(), { ok: false, code: "unsettled" });
  }
});

test("re-check visibility, live and session permissions, revision and settlement after the fetch", async t => {
  for (const change of [
    f => { f.workspace.archivingAt = "now"; }, f => { f.workspace.id = "other"; },
    f => { f.agent.workspaceId = "other"; }, f => { f.agent.internal = true; },
    f => { f.agent.lastSettledTurnId = "next"; }, f => { f.agent.updatedAt = "later"; },
    f => { f.account.permissions = []; }, f => { f.context.account.permissions = []; },
    f => { f.context.paseo.agents.list = async () => ({ entries: [] }); },
    f => f.unassign(),
  ]) {
    const f = await fixture(t);
    const { page } = f;
    f.timeline.refetch = async () => {
      await change(f);
      return page;
    };
    assert.equal((await f.reply()).ok, false, String(change));
  }
});

test("never forward SDK errors or probe a session after a preflight scope change", async t => {
  const { reply, timeline, context, queries } = await fixture(t);
  timeline.refetch = async () => { throw Error("private diagnostic"); };
  assert.deepEqual(await reply(), { ok: false, code: "unavailable" });
  timeline.refetch = async () => queries.push("unexpected");
  context.paseo.workspaces.ref = () => ({ refresh: async () => {
    context.account.permissions = [];
    return { id: owner.workspaceId };
  } });
  assert.equal((await reply()).ok, false);
  assert.deepEqual(queries, []);
});

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { observeBook, sessionLinks } from "../client/book.ts";
import * as side from "../client/side.ts";
import { sessions, sourceTitle, triage } from "../client/sessions.ts";
import { answer, ask, brief, chatScope, decisionContext, decisionMatches, matchesStep, readReply, replySource,
  sourceKey } from "../client/side.ts";
import { project, writeEvents } from "../shared/goals.ts";

const scope = { hostId: "east", accountId: "operator" };
const owner = { agentId: "jo", workspaceId: "billing" };
const step = { goalId: "invoice", taskId: "tax" };
const create = { kind: "create", goalId: "invoice", target: "Invoice", acceptance: "Totals agree" };
const changes = [create,
  { ...step, kind: "plan", title: "Rounding", reason: "Split work", dependsOn: [] },
  { ...step, kind: "assign", owner },
  { ...step, kind: "declare", status: "blocked", reason: "Round per line?", artifact: null },
  { ...step, kind: "plan", taskId: "print", title: "Print", reason: "Hard copy", dependsOn: ["tax"] },
  { ...step, kind: "plan", taskId: "email", title: "Send", reason: "Copies", dependsOn: [] },
  { ...step, kind: "declare", taskId: "email", status: "done", artifact: "ref-7", reason: null },
  { ...step, kind: "check", taskId: "email", artifact: "ref-7", result: "pass", evidence: "Received PDF" },
  { ...create, target: "Unrelated goal", goalId: "other" },
];
const book = { ...scope, version: 1, revision: changes.length,
  events: changes.map((change, i) => ({ change, at: i + 1, requestId: `r${i}` })) };
const goals = project(book);
const [goal] = goals;
const [tax, print, email] = goal.tasks;
const row = { serverId: "east", id: "jo", key: "east-jo", title: "Jo", workspaceId: "billing",
  status: "idle", state: "Idle", updated: "2026-12-01T10:00:00Z", requests: 0, turnId: "turn" };
const other = { ...row, serverId: "west", key: "west-jo", title: "Foreign", cause: "Unrelated" };
const room = { hostId: "east", goals, rows: [other, row] };
const text = result => [result.summary, ...result.sources.map(source => source.detail)].join(" ");

test("private chat scope survives unrelated churn but not a different viewer or screen", () => {
  const viewer = { scope, identity: "reader", writable: true };
  const initial = chatScope(room, viewer);
  assert.equal(chatScope({ ...room, goals: [], rows: [{ ...row, updated: "later" }], revision: 99 }, viewer), initial);
  for (const change of [{ hostId: "west" }, { goal }, { goal, task: tax }, { session: row }]) {
    assert.notEqual(chatScope({ ...room, ...change }, viewer), initial);
  }
  for (const change of [{ identity: "other" }, { writable: false }, { scope: { ...scope, accountId: "other" } }]) {
    assert.notEqual(chatScope(room, { ...viewer, ...change }), initial);
  }
  assert.notEqual(chatScope({ ...room, session: row }, viewer),
    chatScope({ ...room, session: { ...row, key: "replaced" } }, viewer));
});

test("replay uses current records at the original key, never a new namesake or old private label", () => {
  const turn = ask("What is Jo doing?", room);
  const updated = { ...row, title: "Now billing", cause: "Confirm totals?", state: "Question", requests: 1 };
  const replacement = { ...other, title: "Jo" };
  const current = answer(turn, { ...room, rows: [replacement, updated] });
  assert.equal(current.sources[0].session, updated);
  assert.match(text(current), /Confirm totals/);
  assert.match(current.focus.label, /Now billing/);
  const gone = answer(turn, { ...room, rows: [replacement] });
  assert.deepEqual(gone.sources, []);
  assert.doesNotMatch(JSON.stringify([turn, gone]), /"Jo"|Now billing|Confirm totals/);
  const named = ask("What's blocking Invoice?", room);
  const amended = { ...goal, tasks: [email], target: "Billing" };
  const changed = answer(named, { ...room, goals: [amended, { ...goal, goalId: "new" }] });
  assert.match(changed.focus.label, /Billing/);
  assert.doesNotMatch(text(changed), /Round per line/);
  assert.deepEqual(answer(named, { ...room, hostId: "west" }).sources, []);
});

test("pending requests lead Next without losing the linked step or session lineage", () => {
  const pending = { ...row, requests: 1, state: "Question", cause: "Approve totals?", parentId: "p" };
  const parent = { ...row, key: "p", id: "p", title: "Parent" };
  const child = { ...row, key: "c", id: "c", title: "Child", parentId: "jo" };
  const planned = { ...tax, status: "planned", reason: null };
  const target = { ...goal, tasks: [planned, ...[1, 2, 3].map(i => ({ ...planned, taskId: `more${i}` }))] };
  const context = { ...room, goals: [target], rows: [child, pending, parent, other] };
  const result = answer("Next", { ...context, session: pending });
  assert.match(result.summary, /Review the pending request in Paseo chat/);
  assert.deepEqual(result.sources.map(s => s.session ?? s.task), [pending, planned, parent, child]);
  assert.doesNotMatch(text(result), /start work|Unrelated/);
  for (const selection of [{ goal: target }, { goal: target, task: planned }, {}]) {
    const scoped = answer("Next", { ...context, ...selection });
    assert.equal(scoped.sources[0].session, pending);
    assert.ok(scoped.sources.some(source => source.task === planned));
    assert.doesNotMatch(text(scoped), /start work/);
  }
});

test("Next reserves the linked slot for the actionable step when Jo owns accepted and blocked work", () => {
  const pending = { ...row, requests: 1, parentId: "p" };
  const parent = { ...row, key: "p", id: "p" };
  const child = { ...row, key: "c", id: "c", parentId: "jo" };
  const accepted = { ...email, owner, title: "A", review: { result: "accept" } };
  const blocked = { ...tax, title: "B" };
  const target = { ...goal, tasks: [accepted, blocked] };
  const result = answer("Next", { ...room, goals: [target], rows: [parent, pending, child], session: pending });
  assert.match(result.summary, /pending request/);
  assert.deepEqual(result.sources.map(s => s.session ?? s.task), [pending, blocked, parent, child]);
});

test("a pending owner shared by a five-step chain does not hide its root", () => {
  const pending = { ...row, requests: 1 };
  const chain = Array.from({ length: 5 }, (_, i) => {
    const dependsOn = i ? [`s${i - 1}`] : [];
    return { ...print, owner, taskId: `s${i}`, title: `Step ${i}`, dependsOn, waitingOn: dependsOn, blockerPaths: [] };
  });
  const target = { ...goal, tasks: [...chain].reverse() };
  const fleet = { ...room, rows: [pending], goals: [target] };
  for (const selection of [{}, { session: pending }, { goal: target, task: chain[4] }]) {
    const result = answer("Next", { ...fleet, ...selection });
    assert.equal(result.sources[0].session, pending);
    assert.equal(result.sources[1].task, chain[0]);
    assert.ok(result.sources.length <= 4);
  }
  const tie = { ...target, tasks: [{ ...chain[0], taskId: "other", owner: null }, chain[0]] };
  assert.equal(answer("Next", { ...fleet, goals: [tie] }).sources[1].task, chain[0]);
});

test("a complete title wins over kind syntax, including ambiguous complete titles", () => {
  const timeout = { ...print, title: "Session timeout" };
  const session = { ...row, title: "Fix session timeout" };
  const fleet = { ...room, goals: [{ ...goal, tasks: [timeout] }], rows: [session] };
  const result = answer("Status of Session timeout", fleet);
  assert.equal(result.sources[0]?.task, timeout);
  assert.match(result.focus.label, /^Step/);
  assert.equal(answer("Status of session Fix session timeout", fleet).sources[0]?.session, session);
  const ambiguous = answer("Status of Session timeout", { ...fleet, rows: [{ ...session, title: timeout.title }] });
  assert.match(ambiguous.summary, /which/i);
  assert.deepEqual(ambiguous.sources, []);
});

test("a question mark inside a quoted title does not start a second question", () => {
  const task = { ...print, title: "Ready to ship?" };
  const fleet = { ...room, goals: [{ ...goal, tasks: [task] }] };
  assert.equal(answer('Status of "Ready to ship?"', fleet).sources[0]?.task, task);
  assert.equal(answer("Status of “Ready to ship?”", fleet).sources[0]?.task, task);
  const mixed = answer('Status of "Ready to ship?"? What changed?', fleet);
  assert.match(mixed.summary, /one question at a time/i);
  assert.deepEqual(mixed.sources, []);
});

test("history expansion follows the original event, not its index or private payload", () => {
  const before = answer("Changes", { ...room, goal, task: email }).sources;
  const events = [...book.events, { at: 10, requestId: "new", change: { ...changes[7], evidence: "Confidential" } }];
  const [updated] = project({ ...book, revision: events.length, events });
  const after = answer("Changes", { ...room, goal: updated, task: updated.tasks[2] }).sources;
  const key = sourceKey(before[0]);
  assert.notEqual(key, sourceKey(after[0]));
  assert.equal(key, sourceKey(after[1]));
  assert.doesNotMatch(JSON.stringify(after.map(sourceKey)), /Confidential|Received PDF|Invoice|Send/);
});

test("unsupported multi-question prompts request one question, even with a misleading visible name", () => {
  const focus = answer("Status of Print", room).focus;
  const fleet = { ...room, rows: [{ ...row, title: "it blocked? what's" }] };
  for (const prompt of ["Is it blocked? What’s next?", "Status of Print? What changed?"]) {
    const result = answer(prompt, fleet, focus);
    assert.match(result.summary, /one question at a time/i);
    assert.deepEqual(result.sources, []);
  }
});

test("Next reaches an actionable root across waiting steps even without a recorded blocker", () => {
  const tasks = Array.from({ length: 12 }, (_, i) => {
    const dependsOn = i ? [`s${i - 1}`] : [];
    return { ...print, taskId: `s${i}`, title: i ? `Step ${i}` : "Prepare sample",
      dependsOn, waitingOn: dependsOn, blockerPaths: [] };
  });
  const ledger = { ...goal, target: "Payments ledger", tasks: [...tasks].reverse() };
  const fleet = { ...room, goals: [ledger] };
  const first = answer("What is blocking the Payments ledger?", fleet);
  assert.match(first.summary, /0 blocked · 11 waiting/);
  for (const result of [answer("What should I do next?", fleet, first.focus),
    answer("Next", { ...fleet, goal: ledger, task: tasks[2] }), answer("Next", { ...fleet, goal: ledger, task: tasks[11] })]) {
    assert.equal(result.sources[0].task, tasks[0]);
    assert.match(result.sources[0].name, /Prepare sample/);
    assert.ok(result.sources.length <= 4);
  }
  tasks[0].waitingOn = ["s2"];
  assert.ok(answer("Next", { ...fleet, goal: ledger, task: tasks[2] }).sources.length <= 4);
});

test("pending prerequisite requests outrank advice for a dependent without including unrelated owners", () => {
  const pending = { ...row, state: "Question", requests: 1, cause: "Which label?" };
  const root = { ...tax, status: "planned", reason: null };
  const target = { ...goal, tasks: [root, print] };
  const result = answer("Next", { ...room, goal: target, task: print, rows: [{ ...other, requests: 1 }, pending] });
  assert.equal(result.sources[0].session, pending);
  assert.match(result.summary, /pending request in Paseo chat/);
  assert.ok(result.sources.some(s => s.task === root));
  assert.doesNotMatch(text(result), /start work|Unrelated/);
});

test("generic questions refer to focused work; arbitrary subjects do not", () => {
  const focus = answer("What changed for Print?", room).focus;
  for (const prompt of ["What is holding this up? Am I waiting for a decision?", "Is this blocked?",
    "Is anything blocked?", "Are there any blockers?", "What is waiting on me?"]) {
    const result = answer(prompt, room, focus);
    assert.match(text(result), /Round per line/, prompt);
    assert.match(result.focus.label, /Print/);
  }
  assert.match(answer("Is it done?", { ...room, goal }).summary, /1\/3 reported.*1 checked.*0 accepted/i);
  for (const prompt of ["Is Inventory blocked?", "Is Payroll done?", "Is anything blocked? Is Payroll blocked?"]) {
    assert.deepEqual(answer(prompt, room, focus).sources, []);
  }
});

test("only the related same-title tracking trio defaults to the goal; kinds resolve collisions", () => {
  const events = writeEvents({ requestId: "track", change: { ...create, kind: "track", ...step, title: "Invoice", owner } })
    .map(event => ({ ...event, at: 1 }));
  const tracked = project({ ...book, revision: events.length, events });
  const session = { ...row, title: "Invoice" };
  const fleet = { ...room, goals: tracked, rows: [session] };
  assert.match(answer("Status of Invoice", fleet).focus.label, /^Goal/);
  for (const kind of ["goal", "step", "session"]) {
    const result = answer(`What is blocking the ${kind} Invoice?`, fleet);
    assert.match(result.focus.label, new RegExp(`^${kind}`, "i"));
  }
  for (const rows of [[], [{ ...session, serverId: "west" }], [{ ...session, workspaceId: "other" }],
    [session, { ...other, title: "Invoice" }]]) {
    const unclear = answer("Status of Invoice", { ...fleet, rows });
    assert.deepEqual(unclear.sources, []);
    assert.match(unclear.summary, /which/i);
  }
});

test("attention in Side chat reports live requests only and respects owner scope", () => {
  const failed = { ...row, state: "Error", cause: "Provider unavailable" };
  const pending = { ...other, state: "Permission", requests: 2, attention: true, cause: "Review plan" };
  const fleet = { ...room, rows: [failed, pending] };
  const result = answer("What needs my attention?", fleet);
  assert.deepEqual(result.sources.map(s => s.session), [pending]);
  assert.match(result.summary, /2 pending requests/i);
  const scoped = answer("What needs my attention?", { ...fleet, goal });
  assert.equal(scoped.sources.length, 0);
  assert.match(scoped.summary, /in view/i);
  assert.match(text(answer("Errors", fleet)), /Provider unavailable/);
});

test("ordinary side results hide workers but preserve live requests and scoped lineage", () => {
  const worker = { ...row, key: "e-child", id: "child", title: "Worker", status: "running",
    parentId: row.id, worker: true };
  const fleet = { ...room, goals: [], rows: [row, worker] };
  assert.doesNotMatch(text(answer("What's running?", fleet)), /Worker/);
  assert.ok(!answer("What's running?", fleet).sources.some(s => s.session === worker));
  assert.ok(answer("Progress", { ...fleet, session: row }).sources.some(s => s.session === worker));
  const pending = { ...worker, requests: 1, attention: true, state: "Question", cause: "Confirm totals?" };
  assert.match(text(answer("Next", { ...fleet, rows: [row, pending] })), /Confirm totals/);
});

test("a nested request names its actual source and visible root across side chat and triage", () => {
  const entry = (id, parent, projectKey = "p") => ({
    agent: { id, title: id, labels: { "paseo.parent-agent-id": parent },
      pendingPermissions: id === "Audit" ? [{ kind: "question", title: "Confirm totals?" }] : [] },
    project: { projectKey },
  });
  for (const [ancestor, title] of [[entry("Lead"), "Audit · for Lead"], [entry("Lead", null, "other"), "Worker · Audit"],
    [entry("Different"), "Worker · Audit"]]) {
    const { rows } = sessions("east", { entries: [ancestor, entry("Helper", "Lead"), entry("Audit", "Helper")],
      pageInfo: { hasMore: false } });
    const [item] = triage(rows, "", "Attention");
    assert.equal(sourceTitle(item), title);
    const context = { goals: [], hostId: "east", rows };
    for (const result of [answer("Next", context), answer("Status of Audit", context)]) {
      assert.equal(result.sources[0].session, rows[2]);
      assert.equal(result.sources[0].name, `Session · ${title}`);
      if (result.focus) assert.equal(result.focus.label, `Session · ${title}`);
    }
  }
});

test("session waits are visible alongside alerts, without claiming a recorded dependency", () => {
  const permission = { ...row, requests: 1, state: "Permission", cause: "Review plan" };
  const waiting = { ...other, state: "Waiting", title: "Reconcile transactions", waitingOn: 2, cause: "" };
  const errors = Array.from({ length: 5 }, (_, i) => ({ ...row, key: `e${i}`, state: "Error" }));
  const result = answer("Is anything blocked?", { ...room, goals: [], rows: [...errors, waiting, permission] });
  assert.equal(result.sources[0].session, permission);
  assert.ok(result.sources.some(s => s.session === waiting));
  assert.match(text(result), /Waiting on 2/);
  assert.match(result.summary, /1 session waiting/i);
  assert.match(result.summary, /do not establish dependencies/i);
  const alone = answer("Blocked", { ...room, goals: [], rows: [{ ...waiting, state: "Idle" }] });
  assert.match(text(alone), /Waiting on 2/);
});

test("resolve named work before intent, retain its focus, and reset explicitly", () => {
  const ledger = { ...goal, target: "Payments ledger" };
  const refunds = { ...goals[1], target: "Refund ledger", tasks: [{ ...tax, reason: "Refund policy?" }] };
  const fleet = { ...room, goals: [refunds, ledger] };
  const result = answer("What is blocking the Payments ledger?", fleet);
  assert.match(result.summary, /1 blocked.*1 waiting/i);
  assert.match(text(result), /Round per line/);
  assert.ok(result.sources.every(source => source.goal === ledger));
  assert.match(result.focus.label, /Payments ledger/);
  const follow = answer("What should I do next?", fleet, result.focus);
  assert.match(text(follow), /Record a decision/);
  assert.doesNotMatch(text(follow), /Refund policy/);
  assert.match(text(answer("Next", fleet)), /Refund policy/);
  const review = { ...ledger, target: "Payments review" };
  assert.match(text(answer("What's blocking Payments review?", { ...room, goals: [review] })), /Round per line/);
  for (const prompt of ["What is blocking the ledger?", "Status of Inventory", "What's next for Payments fraud?",
    "What's next for the Payments ledger and Refund ledger?"]) {
    const unclear = answer(prompt, fleet, result.focus);
    assert.deepEqual(unclear.sources, []);
    assert.match(unclear.summary, /which|name|match/i);
    assert.deepEqual(answer("Next", fleet, unclear.focus).sources, []);
  }
});

test("named steps and sessions never widen a detail view or substitute a different host", () => {
  const result = answer("What changed for Print?", room);
  assert.ok(result.sources.some(s => s.task === print));
  assert.ok(result.sources.every(s => !s.task || s.task === print));
  assert.match(text(answer("Why is it blocked?", room, result.focus)), /Round per line/);
  assert.deepEqual(answer("What's next for Rounding?", { ...room, goal, task: email }).sources, []);
  assert.deepEqual(answer("What's next for Foreign?", { ...room, session: row }).sources, []);
  assert.deepEqual(answer("Status of Unrelated goal?", { ...room, goal }).sources, []);
  const session = answer("What is Foreign doing?", room);
  assert.equal(session.sources[0].session, other);
  assert.doesNotMatch(text(answer("Next", room, session.focus)), /Round per line/);
});

test("follow-ups use current evidence only and respect a narrower screen", () => {
  const first = answer("What is Jo doing?", room);
  const refreshed = { ...row, state: "Question", requests: 1, cause: "Confirm totals?" };
  const latest = answer("What should I do next?", { ...room, rows: [refreshed] }, first.focus);
  assert.equal(latest.sources[0].session, refreshed);
  assert.doesNotMatch(text(latest), /start work/i);
  assert.deepEqual(answer("Next", { ...room, goal, task: email }, first.focus).sources, []);
  const focus = answer("Status of Invoice", room).focus;
  assert.match(text(answer("What is blocking it?", room, focus)), /Round per line/);
  assert.deepEqual(answer("Next", { ...room, goals: [goals[1]] }, focus).sources, []);
  assert.deepEqual(answer("What's blocking Joann?", room).sources, []);
  assert.deepEqual(answer("What's blocking Jo?", { ...room, rows: [{ ...row, title: "Joann" }] }).sources, []);
});

test("session-only overview shows observed activity and last updates, not inferred history or estimates", () => {
  const active = { ...row, state: "Running", status: "running", started: new Date(Date.now() - 600000).toISOString() };
  const latest = { ...other, updated: "2026-12-12T10:00:00Z" };
  const fleet = { ...room, goals: [], rows: [active, latest] };
  for (const prompt of ["What's running?", "What's running right now?", "How long have they been running?",
    "How long has it been running?", "How much time is left?", "Catch me up"]) {
    const result = answer(prompt, fleet);
    assert.equal(result.sources[0]?.session, active);
    assert.match(text(result), /Running.*(started|elapsed)/i);
    assert.doesNotMatch(result.summary, /No goals/);
  }
  assert.match(text(answer("How much time is left?", fleet)), /no eta|cannot estimate/i);
  const away = answer("What changed while I was away?", fleet);
  assert.equal(away.sources[0].session, latest);
  assert.match(text(away), /last.*(observed|update).*not.*history/i);
  assert.match(text(away), /2026-12-12/);
  assert.equal(answer("What changed while away?", fleet).sources[0]?.session, latest);
  const asking = { ...active, state: "Question", requests: 1, cause: "Confirm totals?" };
  assert.match(text(answer("What's running?", { ...fleet, rows: [asking] })), /Question.*Elapsed.*Confirm totals/);
});

test("a pending owner request outranks start-work suggestions even on a planned step", () => {
  const pending = { ...row, state: "Question", requests: 1, cause: "Which label?" };
  const planned = { ...tax, status: "planned", reason: null };
  const target = { ...room, goal: { ...goal, tasks: [planned] }, task: planned, rows: [pending, other] };
  const result = answer("Next", target);
  assert.equal(result.sources[0].session, pending);
  assert.match(result.summary, /Paseo chat/i);
  assert.doesNotMatch(text(result), /start work|Unrelated/);
  const sessionNext = answer("Next", { ...room, goals: [target.goal], rows: target.rows, session: pending });
  assert.match(sessionNext.summary, /Paseo chat/i);
  assert.doesNotMatch(text(sessionNext), /start work|Unrelated/);
});

test("decisions keep the question, current reason and affected steps through resolution, revision and search", () => {
  const decide = { ...step, kind: "decide", reason: "Round totals because of tax rules" };
  const edits = [...changes, decide,
    { ...changes[3], reason: "How do we handle precision?" },
    { ...decide, reason: "Use cents because exports require it" },
    { ...changes[6], taskId: "tax" }, { ...changes[7], taskId: "tax" },
    { ...changes[7], taskId: "tax", kind: "review", result: "accept" }];
  const snapshot = edits => {
    const updated = { ...book, revision: edits.length, events: edits.map((change, i) =>
      ({ change, at: i + 1, requestId: `r${i}` })) };
    return { book: updated, goals: project(updated) };
  };
  const fresh = snapshot(edits);
  const [invoice] = fresh.goals;
  for (const id of ["tax", "print", undefined]) {
    const copy = brief(scope, fresh, "invoice", id);
    assert.match(copy, /Current decision.*Rounding.*Use cents because exports require it/i);
    assert.match(copy, /How do we handle precision/);
    assert.match(copy, /Superseded.*Round totals/i);
    assert.match(copy, /affected.*Print/i);
  }
  assert.doesNotMatch(brief(scope, fresh, "invoice", "email"), /Use cents/);
  assert.match(decisionContext(invoice, invoice.tasks[0]), /Use cents/);
  assert.equal(matchesStep(invoice, invoice.tasks[0], "EXPORTS require"), true);
  assert.equal(matchesStep(invoice, invoice.tasks[0], "round totals"), true);
  assert.equal(matchesStep(invoice, invoice.tasks[2], "exports"), false);
  assert.match(decisionMatches([invoice], "EXPORTS require").get(invoice.tasks[0]),
    /Current decision.*Use cents because exports require it/i);
  assert.match(decisionMatches([invoice], "round totals").get(invoice.tasks[0]),
    /Superseded decision.*Round totals because of tax rules/i);
  const decisions = answer("What was decided for Rounding?", { ...room, goals: fresh.goals });
  assert.match(text(decisions), /Current decision.*Use cents/i);
  const revised = snapshot([...edits, { ...create, kind: "revise", evidence: "New spec", reason: "Updated" }]);
  assert.doesNotMatch(brief(scope, revised, "invoice", "tax"), /Current decision/i);
});

test("chat handoff shows only the current answer for the requested assigned step", () => {
  const decide = { ...step, kind: "decide", reason: "Old answer" };
  const edits = [...changes, { ...changes[2], taskId: "print" }, decide,
    changes[3], { ...decide, reason: "Use invoice total" }];
  const links = (...extra) => {
    const all = [...edits, ...extra];
    const updated = { ...book, revision: all.length,
      events: all.map((change, i) => ({ change, at: i + 1, requestId: `r${i}` })) };
    return sessionLinks({ book: updated, goals: project(updated) }, row).reverse();
  };
  assert.equal(links()[0].task.taskId, "print");
  assert.equal(side.handoffDecision(links(), step), "Use invoice total");
  for (const origin of [undefined, {}, { goalId: "invoice" }, { ...step, goalId: "other" }, { ...step, taskId: "print" }]) {
    assert.equal(side.handoffDecision(links(), origin), undefined);
  }
  assert.equal(side.handoffDecision(links({ ...changes[2], owner: { ...owner, agentId: "another" } }), step), undefined);
  for (const change of [changes[3], changes[1], { ...create, kind: "revise", evidence: "New spec", reason: "Updated" }]) {
    assert.equal(side.handoffDecision(links(change), step), undefined);
  }
  const stale = links();
  stale.at(-1).task.stale = true;
  assert.equal(side.handoffDecision(stale, step), undefined);
});

test("Blocked separates scoped session concerns from recorded dependencies, even without goals", () => {
  const pending = { ...row, state: "Permission", requests: 1, attention: true, cause: "Allow tool?" };
  const failed = { ...other, state: "Error", cause: "Provider unavailable" };
  const clean = { ...goal, tasks: [{ ...email, owner }] };
  const fleet = { ...room, goals: [clean], rows: [failed, pending] };
  for (const context of [fleet, { ...fleet, goals: [] }]) {
    const result = answer("Blocked", context);
    assert.match(text(result), /Allow tool/);
    assert.match(text(result), /Provider unavailable/);
    assert.match(result.summary, /2 sessions.*0.*blocked/i);
  }
  const local = answer("Blocked", { ...fleet, goal: clean });
  assert.match(text(local), /Allow tool/);
  assert.doesNotMatch(text(local), /Provider unavailable/);
  assert.doesNotMatch(text(answer("Blocked", { ...fleet, goal: goals[1] })), /Allow tool|Provider unavailable/);
});

test("stale blocked steps need the decision revisited", () => {
  const stale = { ...tax, stale: true };
  const result = answer("Next", { ...room, goal: { ...goal, tasks: [stale] }, task: stale });
  assert.match(text(result), /revisit.*decision/i);
});

test("overview risks include unlinked requests on all visible hosts, never within one goal", () => {
  const alert = { ...other, attention: true, requests: 1, state: "Question", cause: "Which label?" };
  const fleet = { ...room, rows: [alert, row], goals: [goals[1]] };
  for (const prompt of ["What needs my attention?", "Catch me up", "What's next?", "Progress"]) {
    const result = answer(prompt, fleet);
    assert.ok(result.sources.some(s => s.session === alert));
    assert.match(text(result), /Which label/);
    if (prompt === "Progress") assert.match(result.summary, /0\/0 reported.*0 checked.*0 accepted/);
    assert.doesNotMatch(result.summary, /No risk|0 need attention/i);
    assert.doesNotMatch(text(answer(prompt, { ...fleet, goal })), /Which label/);
  }
});

test("private answers follow the selected dependency, event and evidence, not the whole book", () => {
  const blocked = answer("Why is this blocked?", { ...room, goal, task: print });
  assert.match(text(blocked), /Round per line/);
  assert.ok(blocked.sources.some(source => source.task === tax && source.name.includes("Rounding")));
  const focused = { ...room, goal, task: email };
  assert.match(text(answer("What's next?", focused)), /review/i);
  assert.match(text(answer("what changed?", focused)), /check.*Received PDF/i);
  assert.match(text(answer("Any evidence?", focused)), /ref-7.*Received PDF/);
  assert.doesNotMatch(text(answer("Risks", focused)), /Round per line|Unrelated/);
  assert.match(text(answer("progress", { ...room, goal })), /1\/3/);
  assert.match(text(answer("Catch me up", room)), /Round per line/);
  assert.match(text(answer("What is happening?", { ...room, goal, task: tax })), /Jo/);
});

test("a standalone session reports visible metadata and labels, never a sibling's goals or an inferred reply", () => {
  const child = { ...row, id: "child", key: "c", parentId: row.id, title: "Audit",
    state: "Question", requests: 1, cause: "Which table?" };
  const target = { ...room, rows: [...room.rows, child], session: child };
  assert.match(text(answer("why blocked", target)), /Which table/);
  assert.match(text(answer("next", target)), /Paseo chat/i);
  const status = answer("What's happening?", target);
  assert.ok(status.sources.some(source => source.session === row));
  assert.doesNotMatch(text(status), /Round per line|Unrelated|Foreign/);
  assert.match(text(answer("What changed?", target)), /2026-12-01.*(history|change)/i);
  const parent = answer("progress", { ...target, session: row });
  assert.ok(parent.sources.some(source => source.session === child));
  assert.ok(parent.sources.some(source => source.task === tax));
  assert.doesNotMatch(text(parent), /Foreign|Unrelated/);
});

test("answers are bounded, admit unsupported questions and distinguish stale operator evidence", () => {
  const unknown = answer("Write a poem", room);
  assert.match(unknown.summary, /can't answer/i);
  assert.deepEqual(unknown.sources, []);
  const revised = project({ ...book, revision: book.revision + 1, events: [...book.events,
    { requestId: "new", at: 100, change: { ...create, kind: "revise", reason: "New scope", evidence: "Memo" } }] });
  const stale = answer("evidence", { ...room, goals: revised, goal: revised[0], task: revised[0].tasks[2] });
  assert.match(text(stale), /stale/i);
  assert.doesNotMatch(text(stale), /Received PDF/);
  const large = answer("risks", { ...room, goals: Array(50).fill({ ...goal, tasks: [
    { ...tax, reason: "x".repeat(2000) }] }) });
  assert.ok(large.sources.length <= 4 && text(large).length < 1800);
});

test("manual brief uses a successful new read only, including exact goal, step and revision", async t => {
  let result = { ok: true, book };
  const watch = observeBook({ scope, current: () => true, check: async () => true },
    { read: async () => result }, () => {});
  t.after(watch.stop);
  await flush();
  const fresh = await watch.refresh();
  assert.equal(brief(scope, fresh, "invoice", "print"),
    "Factory · east · revision 9\nGoal: Invoice\nAcceptance: Totals agree\nStep: Print · Waiting\nDepends on: Rounding (Blocked)\nOpen question · Rounding: Round per line?");
  assert.match(brief(scope, fresh, "invoice", "tax"), /Open question · Rounding: Round per line\?/);
  assert.doesNotMatch(brief(scope, fresh, "invoice", "email"), /Round per line/);
  assert.equal(brief(scope, fresh, "invoice", "missing"), undefined);
  assert.equal(brief({ ...scope, accountId: "other" }, fresh, "invoice"), undefined);
  result = { ok: false, code: "unavailable" };
  assert.equal(await watch.refresh(), undefined);
  result = { ok: true, book: { ...book, hostId: "west" } };
  assert.equal(await watch.refresh(), undefined);
});

const access = { scope, current: () => true, check: async () => true };
const request = { ...scope, ...step, owner, expectedRevision: 9, mode: "compare", expectedText: "ok\n" };
const result = { ok: true, ...scope, ...step, owner, revision: 9, mode: "compare", turnId: "turn",
  seqEnd: 20, epoch: "e", checkedAt: 123, match: true, replySha256: "a".repeat(64), expectedSha256: "a".repeat(64) };

test("only attributed comparisons and explicit proposal previews reach the operator", async () => {
  const run = value => readReply(access, request, row, () => true, async () => value);
  assert.deepEqual(await run(result), result);
  for (const patch of [{ accountId: "other" }, { hostId: "west" }, { goalId: "other" }, { taskId: "print" },
    { owner: { ...owner, workspaceId: "other" } }, { owner: { ...owner, agentId: "other" } },
    { revision: 8 }, { mode: "proposal" }, { match: false }, { turnId: "older" }]) {
    assert.equal((await run({ ...result, ...patch })).ok, false);
  }
  const { expectedText, ...target } = request;
  const { match, expectedSha256, ...source } = result;
  const proposal = { ...source, mode: "proposal", title: "Check credits" };
  assert.deepEqual(await readReply(access, { ...target, mode: "proposal" }, row,
    () => true, async () => proposal), proposal);
  assert.equal((await readReply(access, { ...target, mode: "proposal" }, row,
    () => true, async () => ({ ...proposal, revision: 8 }))).ok, false);
  assert.equal((await readReply(access, request, { ...row, unsettled: true },
    () => true, async () => result)).ok, false);
  assert.notEqual(replySource(book, goal, tax, [row]), replySource({ ...book, revision: 10 }, goal, tax, [row]));
  for (const patch of [{ updated: "new" }, { key: "new" }, { state: "Running" }, { turnId: "new" }]) {
    assert.notEqual(replySource(book, goal, tax, [row]), replySource(book, goal, tax, [{ ...row, ...patch }]));
  }
  assert.equal(replySource(book, goal, tax, [other]), undefined);
});

test("late replies, lost live authority and SDK errors never expose a receipt", async () => {
  let current = true;
  const pending = Promise.withResolvers();
  const reading = readReply(access, request, row, () => current, () => pending.promise);
  await flush();
  current = false;
  pending.resolve(result);
  assert.equal((await reading).ok, false);
  let calls = 0;
  const revoked = { ...access, check: async () => ++calls === 1 };
  assert.equal((await readReply(revoked, request, row, () => true, async () => result)).ok, false);
  const failure = await readReply(access, request, row, () => true, async () => { throw Error("private"); });
  assert.deepEqual(failure, { ok: false, code: "unavailable" });
});

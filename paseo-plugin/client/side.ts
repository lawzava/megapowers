import type { Goal, GoalBook, GoalChange, GoalRead, Task } from "../shared/goals.ts";
import { isReplyRequest, type ReplyRequest, type ReplyResult } from "../shared/reply.ts";
import type { RoomAccess, Snapshot } from "./book.ts";
import type { StepOrigin } from "./room-context.tsx";
import { ownerOf, progress, stateOf, type Step } from "./room.ts";
import { elapsed, isWorker, sourceTitle, visibleRoots, type Session } from "./sessions.ts";

export function dependencies(goal: Goal, task: Task) {
  return goal.tasks.filter(t => task.dependsOn.includes(t.taskId));
}

// Visit each prerequisite once, even on a diamond. For Next, stop at accepted work.
function ancestry(goal: Goal, task?: Task, unresolved = false) {
  if (!task) return goal.tasks;
  const index = new Map(goal.tasks.map(t => [t.taskId, t]));
  const seen = new Set([task]);
  for (const t of seen) {
    for (const id of unresolved ? t.waitingOn : t.dependsOn) {
      const parent = index.get(id);
      if (parent) seen.add(parent);
    }
  }
  return [...seen];
}

// The projection clears a resolved blocker. Pair each decision with its original
// question, then distinguish a later decision, reopened blocker or changed plan.
function decisions(goal: Goal) {
  const index = new Map(goal.tasks.map(t => [t.taskId, t]));
  const questions = new Map<string, string>();
  const latest = new Map<string, number>();
  const records: { step: Task; reason: string; question?: string }[] = [];
  for (const { change } of goal.history) {
    if (change.kind === "revise") latest.clear();
    if (!("taskId" in change)) continue;
    const id = change.taskId;
    if (change.kind === "plan") latest.delete(id);
    if (change.kind === "declare" && change.status === "blocked") {
      latest.delete(id);
      questions.set(id, change.reason ?? "");
    }
    if (change.kind === "decide") {
      latest.set(id, records.length);
      records.push({ step: index.get(id)!, reason: change.reason, question: questions.get(id) });
    }
  }
  return records.map((record, i) => ({ ...record,
    status: latest.get(record.step.taskId) === i ? "Current decision" : "Superseded decision" })).reverse();
}

export function handoffDecision(assignments: Step[], origin?: StepOrigin) {
  if (!origin?.goalId || !origin.taskId) return;
  const link = assignments.find(({ goal, task }) => goal.goalId === origin.goalId && task.taskId === origin.taskId);
  if (!link || link.task.stale) return;
  return decisions(link.goal).find(({ step, status }) => step === link.task && status === "Current decision")?.reason;
}

export function decisionContext(goal: Goal, task?: Task) {
  const relevant = new Set(ancestry(goal, task));
  const affected = new Map<Task, string>();
  return decisions(goal).filter(({ step }) => relevant.has(step)).map(({ step, reason, question, status }) => {
    if (!affected.has(step)) {
      const ids = new Set([step.taskId]);
      for (const parent of ids) {
        for (const t of goal.tasks) if (t.dependsOn.includes(parent)) ids.add(t.taskId);
      }
      affected.set(step, goal.tasks.filter(t => ids.has(t.taskId)).map(t => t.title).join(", "));
    }
    return `${status} · ${step.title}: ${reason}\nQuestion: ${question}\nSteps affected in current plan: ${affected.get(step)}`;
  }).join("\n");
}

export function decisionMatches(goals: Goal[], query: string) {
  const term = query.trim().toLowerCase();
  const hits = new Map<Task, string>();
  if (term) for (const goal of goals) {
    for (const { step, status, reason } of decisions(goal)) {
      if (reason.toLowerCase().includes(term)) {
        hits.set(step, (hits.has(step) ? `${hits.get(step)}\n` : "") + `${status}: ${reason}`);
      }
    }
  }
  return hits;
}

export function matchesStep(goal: Goal, task: Task, query: string, matches = decisionMatches([goal], query)) {
  const term = query.trim().toLowerCase();
  return !term || [task.title, task.reason, task.artifact, task.check?.evidence, task.review?.evidence]
    .some(value => value?.toLowerCase().includes(term)) || matches.has(task);
}

export function brief(scope: GoalRead, fresh: Snapshot | undefined, goalId: string, taskId?: string) {
  if (!fresh?.book || fresh.book.hostId !== scope.hostId || fresh.book.accountId !== scope.accountId) return;
  const goal = fresh.goals?.find(item => item.goalId === goalId);
  const task = goal?.tasks.find(item => item.taskId === taskId);
  if (!goal || (taskId && !task)) return;
  const parents = task && dependencies(goal, task).map(t => `${t.title} (${stateOf(t)})`);
  const relevant = ancestry(goal, task);
  const questions = relevant.filter(t => t.status === "blocked").map(t =>
    `Open question · ${t.title}: ${t.reason}${t.stale ? " (revisit against current goal)" : ""}`);
  return [`Factory · ${scope.hostId} · revision ${fresh.book.revision}`, `Goal: ${goal.target}`,
    `Acceptance: ${goal.acceptance}`, task && `Step: ${task.title} · ${stateOf(task)}`,
    parents?.length && `Depends on: ${parents.join(", ")}`, ...questions,
    decisionContext(goal, task)].filter(Boolean).join("\n");
}

// Keep receipts across identical directory polls, never across a new observation.
export function replySource(book: GoalBook, goal: Goal, task: Task, rows: Session[]) {
  const session = ownerOf(task.owner, book.hostId, rows);
  return session && JSON.stringify([book.hostId, book.accountId, book.revision, goal.goalId,
    task.taskId, task.owner, session]);
}

export async function readReply(access: RoomAccess, request: ReplyRequest, row: Session,
  active: () => boolean, check: (request: ReplyRequest) => Promise<ReplyResult>): Promise<ReplyResult> {
  const stale = { ok: false, code: "stale" } as const;
  const current = () => active() && access.current();
  try {
    if (row.unsettled) return { ok: false, code: "unsettled" };
    if (!isReplyRequest(request) || request.hostId !== access.scope.hostId ||
      request.accountId !== access.scope.accountId || ownerOf(request.owner, request.hostId, [row]) !== row ||
      !current() || !await access.check() || !current()) return stale;
    const result = await check(request);
    if (!current() || !await access.check() || !current()) return stale;
    if (!result.ok) return result;
    if (result.hostId !== request.hostId || result.accountId !== request.accountId ||
      result.revision !== request.expectedRevision || result.mode !== request.mode ||
      result.goalId !== request.goalId || result.taskId !== request.taskId ||
      result.owner.agentId !== request.owner.agentId || result.owner.workspaceId !== request.owner.workspaceId ||
      (row.turnId !== undefined && result.turnId !== row.turnId) ||
      (result.mode === "compare" && result.match !== (result.replySha256 === result.expectedSha256))) return stale;
    return result;
  } catch {
    return { ok: false, code: "unavailable" };
  }
}

export function describe(change: GoalChange, goal: Goal) {
  const title = (id: string) => goal.tasks.find(task => task.taskId === id)?.title;
  switch (change.kind) {
    case "create": return `${change.target}\nAccept: ${change.acceptance}`;
    case "revise": return `${change.target}\nAccept: ${change.acceptance}\nWhy: ${change.reason}\nEvidence: ${change.evidence}`;
    case "plan": return `${change.title} · ${change.reason}\nRequires: ${change.dependsOn.map(title).join(", ") || "None"}`;
    case "assign": return change.owner ? "Session linked" : "Unlinked or session outside current view";
    case "declare": return [change.status, change.reason, change.artifact].filter(Boolean).join(" · ");
    case "decide": return change.reason;
    case "check":
    case "review": return `Operator ${change.result} · ${change.artifact}\n${change.evidence}`;
  }
}

export const topics = {
  "Catch me up": /\b(catch|status|happening|going on|summary|update|doing|working|overview|what's up)\b/i,
  "Blocked": /\b(block\w*|stuck|waiting|hold|delayed|dependencies|dependency)\b/i,
  "Changes": /\b(chang\w*|history|latest|recent|happened)\b/i,
  "Progress": /\b(progress|done|complete\w*|finished|how far|left|how much)\b/i,
  "Evidence": /\b(evidence|proof|artifacts?|checks?|reviews?|verified|delivery)\b/i,
  "Next": /\b(next|action|should I do)\b/i,
  "Risks": /\b(risks?|risky|issues?|errors?|concerns?|wrong|attention)\b/i,
  "Running": /\b(running|active|time|how long|elapsed|eta)\b/i,
  "Decisions": /\b(decisions?|decided)\b/i,
};
export type Context = {
  hostId: string; rows: Session[]; goals: Goal[]; session?: Session; goal?: Goal; task?: Task;
  labels?: ReadonlyMap<string, string>;
};
type Source = { name: string; detail: string; full?: string; session?: Session; goal?: Goal; task?: Task; requestId?: string };
export function sourceKey({ session, goal, task, requestId }: Source) {
  return JSON.stringify([session?.key, goal?.goalId, task?.taskId, requestId]);
}
const short = (value: string, limit = 260) => value.length > limit ? value.slice(0, limit) + "…" : value;

type Focus = { label: string; key?: string };
type Choice = { kind: "goal" | "step" | "session"; key: string; label: string; name: string;
  goal?: Goal; task?: Task; session?: Session };
type Answer = { summary: string; sources: Source[]; focus?: Focus };
type Turn = { intent: string; key?: string; issue?: "ambiguous" | "unknown" | "missing" | "multiple" };

// Keep drafts through evidence polls, but never across viewers, access changes or screens.
export function chatScope({ hostId, goal, task, session }: Pick<Context, "hostId" | "goal" | "task" | "session">,
  access?: RoomAccess) {
  return JSON.stringify([hostId, access?.scope.accountId, access?.identity, access?.writable,
    goal?.goalId, task?.taskId, session?.key]);
}

// Parse a subject separately: words in a title (e.g. "Payments review")
// must never select an intent. Only consume known question language; unknown
// words are a name to resolve, not permission to answer across the whole room.
function subject(question: string) {
  const q = question.trim().toLowerCase().replaceAll("’", "'").replace(/[?.!]+$/, "").replace(/\s+/g, " ");
  const clauses = q.split(/[?.!]+\s*/);
  if (clauses.every(clause => /^(?:what(?:'s| is) holding (?:this|it|that) up|am i waiting for a decision|what(?:'s| is) waiting on me)$/.test(clause))) {
    return { intent: "blocked" };
  }
  if (q.replace(/"[^"]*"|“[^”]*”/g, "").includes("?")) return { intent: "", issue: "multiple" as const };
  function generic(text: string) {
    const rest = text.replace(/^(?:(?:what|who|why|how|show)(?:'s| is| are| was| me)?|is|are there) /, "")
      .replace(/^(?:the|this|it|that|they|my|our|any|anything) /, "")
      .replace(/ (?:it|this|that|now|today|here|right now|so far|while (?:i was )?away|since i left|for (?:it|this|that|me)|on (?:this|it))$/, "");
    if (/^(?:catch me up|should i do(?: next)?|needs? (?:my )?attention|up|far|much(?: time)?(?: is)? left|on hold|time left)$/.test(rest)) return true;
    if (/^long(?: (?:has it|have they) been)?(?: running)?$/.test(rest)) return true;
    return Object.values(topics).some(pattern => rest.match(pattern)?.[0] === rest);
  }
  if (generic(q)) return { intent: q };
  const about = q.match(/^(.+?) (?:for|about|of|on|in|with|to) (.+)$/);
  if (about && generic(about[1])) return { intent: about[1], name: about[2] };
  const prefix = q.match(/^((?:what(?:'s| is| are)|who(?:'s| is)) (?:blocking|holding up)|(?:blockers?|status|progress|risks?|evidence|next|changes?)\s*:) (.+)$/);
  if (prefix) return { intent: prefix[1].replace("holding up", "blocking"), name: prefix[2] };
  const suffix = q.match(/^(?:(?:why |how |what )?(?:is|are) |what's |how long has )?(.+?)(?:'s)? (blocked|stuck|waiting|doing|done|progress|status|next|running|been running|risks?|blockers?|decisions?|evidence|updates?)$/);
  if (suffix) return { intent: suffix[2], name: suffix[1] };
  return { intent: "", name: q };
}

function choices({ hostId, goals, rows, goal, task, session, labels }: Context) {
  const options: Choice[] = [];
  if (!session) for (const g of goal ? [goal] : goals) {
    if (!task) options.push({ kind: "goal", key: JSON.stringify([hostId, g.goalId]),
      name: g.target, label: `Goal · ${g.target}`, goal: g });
    for (const t of task ? [task] : g.tasks) {
      options.push({ kind: "step", key: JSON.stringify([hostId, g.goalId, t.taskId]),
        name: t.title, label: `Step · ${t.title} · ${g.target}`, goal: g, task: t });
    }
  }
  const root = visibleRoots(rows);
  if (!goal && !task) for (const r of session ? [session] : rows) {
    const host = labels?.get(r.serverId);
    options.push({ kind: "session", key: `session:${r.key}`, name: r.title,
      label: `Session · ${sourceTitle({ row: r, parent: root(r) })}${host ? ` · ${host}` : ""}`, session: r });
  }
  return options;
}

// A tracked session creates a goal and a same-named first step. Only collapse
// that collision when all three visible records still point to each other.
function trackedGoal(matches: Choice[], context: Context) {
  if (matches.length !== 3) return;
  const target = matches.find(m => m.kind === "goal");
  const step = matches.find(m => m.kind === "step");
  const session = matches.find(m => m.kind === "session")?.session;
  if (target && step?.task && step.goal === target.goal && session &&
    ownerOf(step.task.owner, context.hostId, context.rows) === session) return target;
}

// Resolve explicit names only on submission. A later refresh must not pick a
// different session that happens to inherit the same title.
export function ask(question: string, context: Context, previous?: Focus): Turn {
  const { intent, name, issue } = subject(question);
  if (issue) return { intent, issue };
  if (!name) return previous && !previous.key ? { intent, issue: "missing" } : { intent, key: previous?.key };
  const normalize = (value: string) => value.toLowerCase().replaceAll("’", "'").trim()
    .replace(/\s+/g, " ").replace(/^the /, "").replace(/^["“]|["”]$/g, "").replace(/[?.!]+$/, "");
  const all = choices(context);
  const full = normalize(name);
  const qualified = !all.some(o => normalize(o.name) === full) && full.match(/^(goal|step|session):? (.+)$/);
  const term = qualified ? normalize(qualified[2]) : full;
  const options = qualified ? all.filter(o => o.kind === qualified[1]) : all;
  const exact = options.filter(o => normalize(o.name) === term);
  const words = (value: string) => value.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const matches = exact.length ? exact : options.filter(o => words(term) &&
    ` ${words(normalize(o.name))} `.includes(` ${words(term)} `));
  const match = matches.length === 1 ? matches[0] : trackedGoal(exact, context);
  return match ? { intent, key: match.key } : { intent, issue: matches.length ? "ambiguous" : "unknown" };
}

export function answer(question: string | Turn, context: Context, previous?: Focus): Answer {
  const { intent, key, issue } = typeof question === "string" ? ask(question, context, previous) : question;
  const focus = key ? choices(context).find(o => o.key === key) : undefined;
  if (issue || (key && !focus)) {
    const summary = issue === "ambiguous" ? "Which work? Specify goal, step or session before the full name, or open one." :
      issue === "multiple" ? "Ask one question at a time." :
      issue === "unknown" ? "I can't answer that here. No matching name in this view. Try the full goal, step or session title." :
      "Name the work again or reset focus.";
    return { summary, sources: [], focus: { label: "Choose work" } };
  }
  const scoped = focus ? { ...context, goal: focus.goal, task: focus.task, session: focus.session,
    hostId: focus.session?.serverId ?? context.hostId,
    goals: focus.session && focus.session.serverId !== context.hostId ? [] : context.goals } : context;
  return { ...respond(intent || "status", scoped), focus: focus && { key: focus.key, label: focus.label } };
}

function next(task: Task) {
  switch (stateOf(task)) {
    case "Stale": return task.status === "blocked" ? "Revisit the decision against the current goal" :
      "Reconfirm status against the current goal";
    case "Blocked": return "Record a decision";
    case "Waiting": return "Resolve prerequisites first";
    case "Check failed":
    case "Review rejected": return "Rework the artifact and check again";
    case "Needs check": return "Check the artifact";
    case "Needs review": return "Review the check";
    case "Operator accepted": return "Verify delivery separately";
    case "Working": return "Inspect progress before recording a result";
    default: return "Confirm the owner and start work";
  }
}

function progressText(goal: Goal) {
  const { done, total, checked, accepted } = progress(goal);
  return `${done}/${total} reported · ${checked} checked · ${accepted} accepted`;
}

function respond(question: string, { hostId, rows, goals, goal, task, session, labels }: Context) {
  const sources: Source[] = [];
  function add(source: Source) {
    if (sources.length < 4) sources.push({ ...source, name: short(source.name, 88), detail: short(source.detail) });
  }
  const topic = Object.entries(topics).reverse().find(([, pattern]) => pattern.test(question))?.[0];
  if (!topic) return { summary: "I can't answer that from local records. Try a topic below.", sources };
  const visible = rows.filter(row => row.serverId === hostId);
  const owners = new Map<Task, Session | undefined>();
  function linked(item: Task) {
    if (!owners.has(item)) owners.set(item, ownerOf(item.owner, hostId, visible));
    return owners.get(item);
  }
  const selected = goal ? [goal] : goals;
  const steps: Step[] = selected.flatMap(g => g.tasks
    .filter(t => (!task || t === task) && (!session || linked(t) === session))
    .map(t => ({ goal: g, task: t })));
  const blocked = ({ task: t }: Step) => t.status === "blocked" || !!t.waitingOn.length ||
    t.check?.result === "fail" || t.review?.result === "reject";
  const risk = (step: Step) => blocked(step) || step.task.stale ||
    (step.task.status === "done" && !step.task.review) || !!linked(step.task)?.attention ||
    linked(step.task)?.state === "Error";
  const issues = steps.filter(topic === "Blocked" ? blocked : risk)
    .sort((a, b) => Number(b.task.status === "blocked") - Number(a.task.status === "blocked"));
  const blockedCount = steps.filter(s => s.task.status === "blocked").length;
  const waiting = steps.filter(s => s.task.status !== "blocked" && s.task.waitingOn.length).length;
  const failed = steps.filter(s => s.task.check?.result === "fail" || s.task.review?.result === "reject").length;
  const blockers = `${blockedCount} blocked · ${waiting} waiting${failed ? ` · ${failed} failed checks or reviews` : ""}`;
  const counts = selected.length ? progressText({ ...selected[0], tasks: steps.map(s => s.task) }) : "";
  let summary = task && topic !== "Progress" ? stateOf(task) : `${counts} · ${issues.length} step concerns in view`;

  const root = visibleRoots(rows);
  function report(row: Session, role = labels?.has(row.serverId) ? `Session on ${labels.get(row.serverId)}` : "Session") {
    const duration = elapsed(row.started, Date.now());
    const detail = [row.state, row.status === "running" && (duration ? `Elapsed ${duration}` : "Start time unknown"),
      row.cause, `${row.requests} pending`, row.waitingOn && `Waiting on ${row.waitingOn}`,
      row.backgroundCount && `${row.backgroundCount} background`, `Updated ${row.updated}`].filter(Boolean).join(" · ");
    add({ name: `${role} · ${sourceTitle({ row, parent: root(row) })}`, detail, session: row });
  }
  const work = topic === "Next" && goal && task ? ancestry(goal, task, true).map(task => ({ goal, task })) : steps;
  const scoped = session ? [session] : goal || task
    ? [...new Set(work.map(step => linked(step.task)).filter(r => !!r))]
    : rows.filter(row => !isWorker(row) || row.requests);
  if (topic === "Risks" && /\battention\b/i.test(question)) {
    const pending = scoped.filter(row => row.requests);
    const count = pending.reduce((total, row) => total + row.requests, 0);
    for (const row of pending.slice(0, 4)) report(row);
    return { sources, summary: `${count} pending request${count === 1 ? "" : "s"} in view. ` +
      (pending.length > 4 ? "See Attention in Sessions for the full list." : "Open a session to check its chat.") };
  }
  const running = scoped.filter(r => r.status === "running" && (session || goal || task || !isWorker(r)));
  if (topic === "Running" || (!selected.length && !session && topic === "Changes")) {
    const changes = topic === "Changes";
    const candidates = changes ? [...scoped].sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated)) :
      session ? [session] : running;
    for (const r of candidates.slice(0, 4)) report(r);
    return { sources, summary: changes ? `${scoped.length} visible sessions · Last observed updates, not session history.` :
      `${running.length} sessions running in view. Elapsed time is for the current turn. No ETA available.` };
  }
  const alerts = !session && ["Blocked", "Risks", "Next", "Catch me up", "Progress"].includes(topic)
    ? scoped.filter(r => r.attention || r.requests || r.state === "Error").sort((a, b) => Number(!!b.requests) - Number(!!a.requests))
    : [];
  const pending = topic === "Next" && (session ?? alerts[0])?.requests;
  const pendingAdvice = "Review the pending request in Paseo chat first.";
  if (!session && !selected.length && topic === "Blocked") {
    const waits = scoped.filter(r => r.state === "Waiting" || r.waitingOn);
    // Reserve room for a wait even when a busy host has many alerts.
    for (const r of new Set([...alerts.slice(0, 1), ...waits.slice(0, 1), ...alerts, ...waits])) {
      report(r);
      if (sources.length === 4) break;
    }
    return { sources, summary: `${alerts.length} session${alerts.length === 1 ? "" : "s"} with alerts · ` +
      `${waits.length} session${waits.length === 1 ? "" : "s"} waiting · 0 recorded blocked steps. ` +
      "Session alerts and waits do not establish dependencies." };
  }
  for (const alert of alerts.slice(0, topic === "Blocked" && !issues.length ? 4 : 2)) report(alert);
  if (!session && !selected.length && ["Catch me up", "Next", "Progress"].includes(topic)) {
    for (const r of [...running, ...scoped.filter(r => r.status !== "running")]) {
      if (!alerts.includes(r)) report(r);
      if (sources.length === 4) break;
    }
    return { sources, summary: (pending ? `${pendingAdvice} ` : "") +
      `${scoped.length} visible sessions · ${running.length} running · ${alerts.length} to inspect. ` +
      "Session status does not establish progress or delivery." };
  }
  if (session) {
    report(session, "Session");
    const advice = topic === "Changes" ? `Updated ${session.updated}. No session history here.` :
      topic === "Next" ? pending ? pendingAdvice : "Use Paseo chat to inspect the work or intervene." :
      topic === "Evidence" ? "Status is not delivery evidence." :
      topic === "Blocked" || topic === "Risks" ? session.cause || session.gap ||
        (session.waitingOn ? `Waiting on ${session.waitingOn}. Dependencies unknown.` : "No explicit session cause reported.") :
      topic === "Progress" ? steps.length ? counts : "No linked steps visible. Session status cannot confirm progress or delivery." :
      `${steps.length} linked steps in view. Parent labels do not prove dependencies.`;
    summary = short(`${session.state} · ${advice}`);
  }

  function stepSource({ goal: g, task: t }: Step) {
    const owner = linked(t);
    const note = t.stale ? "Earlier evidence no longer applies" :
      [t.reason, t.artifact, ...[t.check, t.review].map(entry =>
        entry && `${entry.kind}: ${entry.result} · ${entry.evidence}`)].filter(Boolean).join(" · ");
    const detail = [stateOf(t), topic === "Next" && !pending && next(t), note,
      topic === "Evidence" && !t.artifact && !t.stale && "No artifact recorded",
      owner && `${sourceTitle({ row: owner, parent: root(owner) })} (${owner.state})`,
      owner?.cause].filter(Boolean).join(" · ");
    add({ goal: g, task: t, name: `Step · ${t.title} · ${g.target}`, detail });
  }
  function lineage(row: Session) {
    const parent = visible.find(r => r.id === row.parentId);
    if (parent) report(parent, "Parent label");
    for (const child of visible) {
      if (sources.length === 4) break;
      if (child.parentId === row.id) report(child, "Child label");
    }
  }
  if (topic === "Decisions") {
    for (const { goal: g, task: t } of steps) {
      if (!g.history.some(({ change }) => change.kind === "decide" && change.taskId === t.taskId) && !task) continue;
      const full = decisionContext(g, t);
      if (full) add({ goal: g, task: t, name: `Decisions · ${t.title}`, detail: full, full });
      if (sources.length === 4) break;
    }
    summary = sources.some(s => s.task) ? "Recorded decisions and reasons" : "No recorded decisions in this scope.";
  } else if (topic === "Changes") {
    const events = selected.flatMap(g => g.history.filter(({ change }) => session ?
      "taskId" in change && steps.some(step => step.goal === g && step.task.taskId === change.taskId) :
      !task || !("taskId" in change) || change.taskId === task.taskId).map(event => ({ g, event })));
    if (!session) summary = events.length ? "Latest operator changes" : "No recorded changes.";
    for (const { g, event: { at, change, requestId } } of events.reverse().sort((a, b) => b.event.at - a.event.at).slice(0, 4)) {
      const item = "taskId" in change ? g.tasks.find(t => t.taskId === change.taskId) : undefined;
      const full = describe(change, g);
      add({ goal: g, task: item, requestId, name: `History · ${item?.title ?? g.target}`, full,
        detail: `${new Date(at).toLocaleString()} · ${change.kind} · ${full.replaceAll("\n", " · ")}` });
    }
  } else {
    let candidates = steps;
    if (topic === "Blocked" || topic === "Risks") {
      candidates = issues;
      if (!session) summary = issues.length ? (topic === "Blocked" ? blockers : `${issues.length} at risk`) :
        `No ${topic === "Blocked" ? "blocker" : "risk"} recorded in this scope.`;
    } else if (topic === "Evidence") {
      candidates = steps.filter(({ task: t }) => t.artifact || t.stale || t === task);
      if (!session) summary = candidates.length ? "Operator records only. Delivery unverified." : "No artifact recorded.";
    } else if (topic === "Next") {
      // Waiting chains are consequences, not actions. Rank the first unresolved
      // prerequisites ahead of downstream steps, including planned roots.
      function priority({ task: t }: Step) {
        if (t.status === "blocked") return 1;
        if (t.waitingOn.length) return 4;
        if (t.stale || t.check?.result === "fail" || t.review?.result === "reject") return 2;
        return t.review ? 5 : 3;
      }
      candidates = [...work].sort((a, b) => priority(a) - priority(b) ||
        Number(!!linked(b.task)?.requests) - Number(!!linked(a.task)?.requests));
    } else if (topic === "Catch me up") {
      candidates = [...new Set([...issues, ...steps.filter(step => !step.task.review), ...steps])];
    }
    if (task?.waitingOn.length && goal && ["Blocked", "Risks", "Catch me up"].includes(topic)) {
      const roots = task.blockerPaths.map(path => path.at(-1));
      for (const id of new Set([...roots, ...task.waitingOn])) {
        const dependency = goal.tasks.find(t => t.taskId === id);
        if (dependency && dependency !== task) stepSource({ goal, task: dependency });
      }
    }
    if (session && topic === "Next") {
      // Within the four-source budget keep one linked step and both directions
      // of the session lineage before filling any remaining space.
      if (candidates[0]) stepSource(candidates[0]);
      lineage(session);
      candidates.slice(1, 4).forEach(stepSource);
    } else candidates.slice(0, 4).forEach(stepSource);
    if (!session && !candidates.length && steps.length) {
      if (goal && task) stepSource({ goal, task });
      else selected.slice(0, 4).forEach(g => add({ goal: g, name: `Goal · ${g.target}`,
        detail: `${progressText(g)} · ${g.acceptance}` }));
    }
    if (!session && !steps.length) {
      summary = selected.length ? "No steps yet. Start with the acceptance criteria." : "No goals recorded on this host.";
      selected.slice(0, 4).forEach(g => add({ goal: g, name: `Goal · ${g.target}`, detail: g.acceptance }));
    }
  }
  if (session && topic !== "Next") {
    lineage(session);
  } else if (task) {
    const owner = linked(task);
    if (owner && !alerts.includes(owner)) report(owner, "Owner");
  }
  if (alerts.length) {
    const prefix = pending ? `${pendingAdvice} ` : topic === "Progress" ? `${counts} · ` : "";
    summary = prefix + `${alerts.length} session${alerts.length === 1 ? "" : "s"} to inspect · ${issues.length} steps ` +
      (topic === "Blocked" ? `affected · ${blockers}. Session alerts do not establish dependencies.` : "at risk");
  }
  return { summary, sources };
}

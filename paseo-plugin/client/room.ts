import type { Goal, Task } from "../shared/goals.ts";
import { isWorker, triage, type Session } from "./sessions.ts";

export function draftNotice(submitted?: boolean, error?: string, staleRevision?: number) {
  // The host observer can still hold feedback from a previously closed form.
  const feedback = submitted ? error : undefined;
  if (staleRevision === undefined) return feedback;
  return `${feedback ? `${feedback} ` : ""}Revision changed to ${staleRevision}. Copy your edits, cancel and reopen to compare.`;
}

export function ownerOf(owner: Task["owner"], hostId: string, rows: Session[]) {
  return owner ? rows.find(row => row.serverId === hostId && row.id === owner.agentId &&
    row.workspaceId === owner.workspaceId) : undefined;
}

export function canAssign(row: Session, hostId: string) {
  return !isWorker(row) && row.serverId === hostId && !!row.workspaceId &&
    ["idle", "running", "initializing", "error"].includes(row.status);
}

export function prerequisites(goal: Goal, taskId?: string) {
  const excluded = new Set([taskId]);
  // An edit cannot point back into its own branch.
  for (const id of excluded) {
    if (id) for (const task of goal.tasks) if (task.dependsOn.includes(id)) excluded.add(task.taskId);
  }
  return goal.tasks.filter(task => !excluded.has(task.taskId));
}

export function stateOf(task: Task) {
  if (task.stale) return "Stale";
  if (task.status === "blocked") return "Blocked";
  if (task.check?.result === "fail") return "Check failed";
  if (task.review?.result === "reject") return "Review rejected";
  if (task.waitingOn.length) return "Waiting";
  if (task.review) return "Operator accepted";
  if (task.check) return "Needs review";
  if (task.status === "done") return "Needs check";
  return task.status === "working" ? "Working" : "Planned";
}

export function progress(goal: Goal) {
  const reported = goal.tasks.filter(task => task.status === "done" && !task.stale && !task.waitingOn.length &&
    task.check?.result !== "fail" && task.review?.result !== "reject");
  const checked = reported.filter(task => task.check?.result === "pass");
  return { done: reported.length, checked: checked.length,
    accepted: checked.filter(task => task.review?.result === "accept").length, total: goal.tasks.length };
}

export type Step = { goal: Goal; task: Task };

export function stepImpact({ goal, task }: Step) {
  // Paths run from a dependent to its actual blocker. Count destinations, not paths or intermediate steps.
  const held = task.status === "blocked" || failureEvidence(task)
    ? goal.tasks.filter(other => other !== task &&
      other.blockerPaths.some(path => path.at(-1) === task.taskId)).length : 0;
  const first = task.waitingOn.length && goal.tasks.find(other => other.taskId === task.waitingOn[0]);
  const prerequisite = first ? first.title + (task.waitingOn.length > 1 ? ` +${task.waitingOn.length - 1}` : "") : undefined;
  return { goal, task, held, prerequisite };
}

// The dashboard also matches owners, decisions and evidence. Prefer a title
// match over those secondary hits, preserving display order for ties.
export function bestMatch(query: string, goals: Goal[], steps: Step[]) {
  const term = query.trim().toLowerCase();
  if (!term) return;
  const matches: { goal: Goal; task?: Task }[] = [...goals.map(goal => ({ goal })), ...steps];
  const title = ({ goal, task }: typeof matches[number]) => (task?.title ?? goal.target).toLowerCase();
  return matches.find(item => title(item) === term) ?? matches.find(item => title(item).startsWith(term)) ??
    matches.find(item => title(item).includes(term)) ?? matches[0];
}

export function goalLead(goal: Goal) {
  return goal.tasks.find(task => task.stale || task.status === "blocked") ??
    goal.tasks.find(task => task.check?.result === "fail" || task.review?.result === "reject") ??
    goal.tasks.find(task => task.status === "working" && !task.waitingOn.length) ??
    goal.tasks.find(task => !task.review);
}

export function running(owner?: Session) {
  return owner?.state === "Running" && owner.status === "running" && !owner.attention && !owner.requests;
}

export function overview(goals: Goal[], sessions: Session[] = [], hostId?: string) {
  const steps = goals.flatMap(goal => goal.tasks.map(task => ({ goal, task })));
  const routes = new Map<Task, Task[][]>();
  for (const goal of goals) {
    const index = new Map(goal.tasks.map(task => [task.taskId, task]));
    for (const task of goal.tasks) {
      for (const path of task.blockerPaths) {
        if (path.length < 2) continue;
        const root = index.get(path[path.length - 1])!;
        if (!routes.has(root)) routes.set(root, []);
        routes.get(root)!.push(path.map(id => index.get(id)!).reverse());
      }
    }
  }
  const blockers = steps.filter(({ task }) => task.status === "blocked" ||
    task.check?.result === "fail" || task.review?.result === "reject");
  blockers.sort((a, b) => Number(a.task.stale) - Number(b.task.stale) ||
    Number(b.task.status === "blocked") - Number(a.task.status === "blocked") ||
    (routes.get(b.task)?.length ?? 0) - (routes.get(a.task)?.length ?? 0));
  const [focus, ...others] = blockers;
  const risks = [...others, ...steps.filter(item => !blockers.includes(item) &&
    (item.task.stale || (item.task.status === "done" && !item.task.review)))];
  const observed: Step[] = [];
  const moving: Step[] = [];
  for (const step of steps) {
    const state = stateOf(step.task);
    if (state !== "Working" && state !== "Planned") continue;
    const owner = hostId ? ownerOf(step.task.owner, hostId, sessions) : undefined;
    if (running(owner)) observed.push(step);
    else if (state === "Working" && !owner?.attention && !owner?.requests &&
      owner?.state !== "Error") moving.push(step);
  }
  return {
    focus, paths: routes.get(focus?.task) ?? [], risks, steps, moving, observed,
    native: triage(sessions, "", "Attention"),
  };
}

export function railSteps({ focus, risks }: ReturnType<typeof overview>, search: string) {
  return search && focus ? [focus, ...risks] : risks;
}

export function failureEvidence(task: Task) {
  if (task.stale) return;
  if (task.check?.result === "fail") return task.check.evidence;
  if (task.review?.result === "reject") return task.review.evidence;
}

// Each failure and decision is a blocker. The projected paths include
// transitive blockers, so neither step may occur on the other's path.
export function independentFailure(goal: Goal, task: Task) {
  if (task.stale || task.status !== "blocked") return;
  const { risks } = overview([goal]);
  return risks.find(({ task: other }) => failureEvidence(other) &&
    !task.blockerPaths.some(path => path.includes(other.taskId)) &&
    !other.blockerPaths.some(path => path.includes(task.taskId)))?.task;
}

export function goalBrief(goals: Goal[], sessions: Session[] = [], hostId?: string) {
  const { focus, paths, steps, risks, observed, moving } = overview(goals, sessions, hostId);
  const first = (state: ReturnType<typeof stateOf>) => steps.find(item => stateOf(item.task) === state);
  const review = first("Needs review");
  const check = first("Needs check");
  const primary = focus ?? first("Stale") ?? review ?? check ??
    observed.find(item => item.task.status === "working") ?? moving[0] ?? first("Working") ??
    observed[0] ?? first("Planned");
  const task = primary?.task;
  const goal = primary?.goal ?? goals.find(item => !item.tasks.length) ?? goals[0];
  const reason = !task || task.stale ? undefined : task.status === "blocked" ? task.reason :
    failureEvidence(task);
  const evidence = review ?? check;
  const secondary = risks.find(item => failureEvidence(item.task)) ?? (focus || task?.stale ? evidence : undefined);
  const nextEvidence = evidence !== primary && evidence !== secondary ? evidence : undefined;
  return { focus, task, reason, affected: paths.map(path => path[path.length - 1]), review, check, goal, secondary, nextEvidence,
    counts: goal && progress(goal) };
}

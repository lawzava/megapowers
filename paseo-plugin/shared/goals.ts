// The same finite shapes guard RPC input and the stored event log. No host
// imports here: clients can derive the view from the exact book they read.
type Guard<T> = (value: unknown) => value is T;
type Value<G> = G extends Guard<infer T> ? T : never;

function fields<S extends Record<string, Guard<unknown>>>(shape: S) {
  const keys = Object.keys(shape);
  return (value: unknown): value is { [K in keyof S]: Value<S[K]> } =>
    typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key) && shape[key](Reflect.get(value, key)));
}

function oneOf<const T extends string[]>(...values: T) {
  return (value: unknown): value is T[number] => typeof value === "string" && values.includes(value);
}

function text(max: number) {
  return (value: unknown): value is string => typeof value === "string" &&
    value.length <= max && !!value.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
}

function nullable<T>(test: Guard<T>) {
  return (value: unknown): value is T | null => value === null || test(value);
}

const id = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,96}$/.test(value);
const externalId = (value: unknown): value is string => typeof value === "string" &&
  value.length <= 512 && /^[^\s\x00-\x1f\x7f]+$/.test(value);
const note = text(2048);
const scope = { hostId: externalId, accountId: externalId };
const target = { goalId: id, target: text(512), acceptance: note };
const task = { goalId: id, taskId: id };
const evidence = { artifact: externalId, evidence: note };
const owner = fields({ agentId: externalId, workspaceId: externalId });
const dependencies = (value: unknown): value is string[] => Array.isArray(value) &&
  value.length <= 32 && value.every(id) && new Set(value).size === value.length;

const changes = [
  fields({ kind: oneOf("create"), ...target }),
  fields({ kind: oneOf("revise"), ...target, reason: note, evidence: note }),
  fields({ kind: oneOf("plan"), ...task, title: text(512), dependsOn: dependencies, reason: note }),
  fields({ kind: oneOf("assign"), ...task, owner: nullable(owner) }),
  fields({ kind: oneOf("declare"), ...task, status: oneOf("planned", "working", "blocked", "done"),
    reason: nullable(note), artifact: nullable(externalId) }),
  fields({ kind: oneOf("decide"), ...task, reason: note }),
  fields({ kind: oneOf("check"), ...task, ...evidence, result: oneOf("pass", "fail") }),
  fields({ kind: oneOf("review"), ...task, ...evidence, result: oneOf("accept", "reject") }),
] as const;
export type GoalChange = Value<typeof changes[number]>;
const change = (value: unknown): value is GoalChange => changes.some(test => test(value));
const maxEvents = 2048;
const revision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maxEvents;
export const isGoalRead = fields(scope);
const track = fields({ kind: oneOf("track"), ...target, taskId: id, title: text(512), owner });
const write = fields({ ...scope, expectedRevision: revision, requestId: id,
  change: (v: unknown): v is GoalChange | Value<typeof track> => change(v) || track(v) });
export const isGoalWrite = (v: unknown): v is Value<typeof write> =>
  write(v) && (v.change.kind !== "track" || id(`${v.requestId}_assign`));
export type GoalRead = Value<typeof isGoalRead>;
export type GoalWrite = Value<typeof isGoalWrite>;
const event = fields({ requestId: id, at: (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0, change });
export type GoalEvent = Value<typeof event>;

// Tracking is a command, never an event. Both the transaction and the
// receipt check use the same ordered IDs and payloads.
export function writeEvents({ requestId, change }: GoalWrite): Omit<GoalEvent, "at">[] {
  if (change.kind !== "track") return [{ requestId, change }];
  const { goalId, target, acceptance, taskId, title, owner } = change;
  return [
    { requestId, change: { kind: "create", goalId, target, acceptance } },
    { requestId: `${requestId}_plan`, change: { kind: "plan", goalId, taskId, title,
      reason: "Track session", dependsOn: [] } },
    { requestId: `${requestId}_assign`, change: { kind: "assign", goalId, taskId, owner } },
  ];
}

export const isGoalBook = fields({ ...scope, version: (value: unknown): value is 1 => value === 1,
  revision, events: (value: unknown): value is GoalEvent[] =>
    Array.isArray(value) && value.length <= maxEvents && value.every(event) });
export type GoalBook = Value<typeof isGoalBook>;

// All three events share a timestamp and derived IDs. Do not let a single
// event retry claim part of this receipt, or three independent saves claim it.
export function matchesWriteKind(book: GoalBook, { expectedRevision: index, change }: GoalWrite) {
  const entry = book.events[index];
  if (!entry) return false;
  const start = index - (entry.change.kind === "plan" ? 1 : entry.change.kind === "assign" ? 2 : 0);
  const first = book.events[start], step = book.events[start + 1], link = book.events[start + 2];
  const grouped = first?.change.kind === "create" && step?.change.kind === "plan" &&
    link?.change.kind === "assign" && first.at === step.at && step.at === link.at &&
    step.requestId === `${first.requestId}_plan` && link.requestId === `${first.requestId}_assign` &&
    first.change.goalId === step.change.goalId && step.change.goalId === link.change.goalId &&
    step.change.taskId === link.change.taskId && step.change.reason === "Track session";
  return grouped === (change.kind === "track");
}

// Only the scoped response distinguishes real unlinks from redacted IDs.
const result = { ok: (v: unknown): v is true => v === true, book: isGoalBook };
const success = fields(result);
const withUnlinks = fields({ ...result, unlinked: (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= maxEvents && v.every(id) });
const failure = fields({ ok: (v: unknown): v is false => v === false,
  code: oneOf("denied", "invalid", "owner", "stale", "limit", "unavailable") });
export type GoalResult = (Value<typeof success> & { unlinked?: string[] }) | Value<typeof failure>;
export const isGoalResult = (value: unknown): value is GoalResult =>
  success(value) || withUnlinks(value) || failure(value);

type Change<K> = Extract<GoalChange, { kind: K }>;
export type Task = {
  taskId: string;
  title: string;
  dependsOn: string[];
  owner: Change<"assign">["owner"];
  status: Change<"declare">["status"];
  reason: string | null;
  artifact: string | null;
  stale: boolean;
  check: Change<"check"> | null;
  review: Change<"review"> | null;
  waitingOn: string[];
  blockerPaths: string[][];
};
export type Goal = {
  goalId: string;
  target: string;
  acceptance: string;
  history: GoalEvent[];
  tasks: Task[];
};

export class GoalLimitError extends Error {}

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid goal history");
}

function invalidate(task: Task) {
  task.stale = task.status !== "planned" || task.artifact !== null;
  task.check = null;
  task.review = null;
}

// Descendants include the edited task. One visit per node even on diamonds.
function affected(tasks: Task[], taskId: string) {
  const children = new Map(tasks.map(task => [task.taskId, [] as string[]]));
  for (const task of tasks) {
    for (const parent of task.dependsOn) children.get(parent)!.push(task.taskId);
  }
  const ids = new Set([taskId]);
  for (const id of ids) {
    for (const child of children.get(id) ?? []) ids.add(child);
  }
  return ids;
}

function apply(goal: Goal, edit: Exclude<GoalChange, Change<"create">>) {
  if (edit.kind === "revise") {
    goal.target = edit.target;
    goal.acceptance = edit.acceptance;
    goal.tasks.forEach(invalidate);
    return;
  }
  const tasks = goal.tasks;
  const find = (id: string) => tasks.find(task => task.taskId === id);
  const task = find(edit.taskId);
  const dirty = affected(tasks, edit.taskId);
  if (edit.kind === "plan") {
    requireValid(edit.dependsOn.every(id => find(id) && !dirty.has(id)));
    if (!task) {
      if (tasks.length >= 128) throw new GoalLimitError("Step limit reached");
      tasks.push({ taskId: edit.taskId, title: edit.title, dependsOn: edit.dependsOn,
        owner: null, status: "planned", reason: null, artifact: null, stale: false,
        check: null, review: null, waitingOn: [], blockerPaths: [] });
      return;
    }
    task.title = edit.title;
    task.dependsOn = edit.dependsOn;
    invalidate(task);
  } else {
    requireValid(task);
    switch (edit.kind) {
      case "assign":
        task.owner = edit.owner;
        invalidate(task);
        break;
      case "declare":
        requireValid(task.status !== "blocked" && (edit.status !== "blocked" || edit.reason) &&
          (edit.status !== "done" || edit.artifact));
        invalidate(task);
        task.status = edit.status;
        task.reason = edit.reason;
        task.artifact = edit.artifact;
        task.stale = false;
        break;
      case "decide":
        requireValid(task.status === "blocked");
        task.status = "planned";
        task.reason = null;
        task.artifact = null;
        task.stale = false;
        break;
      case "check":
      case "review":
        requireValid(!task.stale && task.status === "done" && task.artifact === edit.artifact &&
          task.dependsOn.every(id => find(id)?.review?.result === "accept"));
        if (edit.kind === "check") {
          task.check = edit;
          task.review = null;
        } else {
          requireValid(task.check?.result === "pass");
          task.review = edit;
        }
        break;
    }
  }
  for (const other of tasks) {
    if (other !== task && dirty.has(other.taskId)) invalidate(other);
  }
}

function showPaths(goal: Goal) {
  const index = new Map(goal.tasks.map(task => [task.taskId, task]));
  for (const task of goal.tasks) {
    task.waitingOn = task.dependsOn.filter(id => index.get(id)?.review?.result !== "accept");
    // Keep one shortest path per real blocker, not all exponentially many paths.
    const paths = new Map([[task.taskId, [task.taskId]]]);
    for (const [id, path] of paths) {
      const current = index.get(id)!;
      if (current.status === "blocked" || current.check?.result === "fail" ||
          current.review?.result === "reject") task.blockerPaths.push(path);
      for (const parent of current.dependsOn) {
        if (!paths.has(parent)) paths.set(parent, [...path, parent]);
      }
    }
  }
}

// Replay is also the stored semantic validator. There is deliberately no
// "verified" or "delivered" state: operator attestations are not host checks.
export function project(book: GoalBook): Goal[] {
  requireValid(book.revision === book.events.length);
  const seen = new Set<string>();
  const goals = new Map<string, Goal>();
  for (const entry of book.events) {
    requireValid(!seen.has(entry.requestId));
    seen.add(entry.requestId);
    const edit = entry.change;
    const goal = goals.get(edit.goalId);
    if (edit.kind === "create") {
      requireValid(!goal);
      if (goals.size >= 64) throw new GoalLimitError("Goal limit reached");
      goals.set(edit.goalId, { goalId: edit.goalId, target: edit.target, acceptance: edit.acceptance,
        history: [entry], tasks: [] });
    } else {
      requireValid(goal);
      apply(goal, edit);
      goal.history.push(entry);
    }
  }
  const result = [...goals.values()];
  result.forEach(showPaths);
  return result;
}

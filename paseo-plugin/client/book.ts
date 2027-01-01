import { isGoalRead, isGoalWrite, matchesWriteKind, project, writeEvents, type Goal, type GoalBook, type GoalRead,
  type GoalResult, type GoalWrite, type Task } from "../shared/goals.ts";
import type { HostView } from "./directory.ts";
import { canAssign, failureEvidence, ownerOf, stepImpact } from "./room.ts";
import type { Draft } from "./room-context.tsx";
import type { Session, TriageItem } from "./sessions.ts";

export type RoomAccess = {
  scope: GoalRead;
  identity: string;
  writable: boolean;
  current(): boolean;
  check(): Promise<boolean>;
};

export function roomAccess(hostId: string, view?: HostView) {
  const access = view?.goals;
  if (access && access.scope.hostId === hostId && isGoalRead(access.scope) && access.current()) return access;
}

export type Snapshot = {
  book?: GoalBook;
  unlinked?: string[];
  goals?: Goal[];
  saving?: boolean;
  receipt?: string;
  // Unlike receipt, this never survives a read, retry or recovered save.
  directDecision?: GoalWrite;
  recordedLink?: string;
  staleRequest?: string;
  uncertain?: GoalWrite;
  error?: string;
  warning?: string;
};

export function currentOwner(goal: Goal, taskId: string, unlinked?: string[]) {
  const last = goal.history.findLast(({ change }) => change.kind === "assign" && change.taskId === taskId);
  if (!last || last.change.kind !== "assign") return null;
  // A masked link and an unlink both replay as null. Only the server knows which.
  return last.change.owner ?? (unlinked?.includes(last.requestId) ? null : undefined);
}

export function sessionLinks({ book, goals, warning }: Snapshot, row: Session) {
  if (!book || !goals || warning || row.serverId !== book.hostId) return [];
  return goals.flatMap(goal => goal.tasks.filter(task => ownerOf(task.owner, book.hostId, [row]))
    .map(task => ({ goal, task })));
}

type LiveRoom = { access: RoomAccess; snapshot: Snapshot } | null;

export function currentLinks(room: LiveRoom, view: HostView | undefined, row: Session) {
  if (!room || !view || room.access !== view.goals || !view.current() || !room.access.current() ||
      !view.rows.includes(row)) return [];
  const { book, uncertain, saving } = room.snapshot;
  const { scope } = room.access;
  if (!book || uncertain || saving || book.hostId !== scope.hostId || book.accountId !== scope.accountId) return [];
  return sessionLinks(room.snapshot, row);
}

export type DecisionIntent = { access: RoomAccess; request: GoalWrite; ownerKey: string };

export function decisionOwner(room: LiveRoom, view: HostView | undefined, step: { goalId?: string; taskId?: string },
  saved?: DecisionIntent) {
  // An unrelated rejected edit can leave its error on a freshly read book.
  if (!room?.access.writable || !view?.scope || !view.observation || (saved && room.snapshot.error)) return;
  const task = room.snapshot.goals?.find(goal => goal.goalId === step.goalId)?.tasks.find(t => t.taskId === step.taskId);
  if (!task || task.stale || task.status !== (saved ? "planned" : "blocked")) return;
  const hostId = room.access.scope.hostId;
  const row = ownerOf(task.owner, hostId, view.rows);
  // This is an existing link, not a new assignment. A worker can own it.
  if (row && ["initializing", "running", "idle", "error"].includes(row.status) && (!saved || row.key === saved.ownerKey) &&
      currentLinks(room, view, row).some(link => link.task === task)) return row;
}

export function savedDecisionOwner(room: LiveRoom, view: HostView | undefined, intent: DecisionIntent) {
  const { access, request } = intent;
  if (!room || room.access !== access || request.change.kind !== "decide") return;
  const { book, receipt, directDecision } = room.snapshot;
  if (!book || request !== directDecision || receipt !== request.requestId || book.hostId !== request.hostId ||
      book.accountId !== request.accountId || book.revision !== request.expectedRevision + 1 ||
      confirm(request, book) !== "confirmed") return;
  return decisionOwner(room, view, request.change, intent);
}

export function pendingStep(room: LiveRoom, view: HostView | undefined, row: Session) {
  const links = currentLinks(room, view, row).filter(({ task }) => !task.stale && task.review?.result !== "accept");
  if (!links.length) return;
  const issues = links.filter(({ task }) => task.status === "blocked" || failureEvidence(task)).map(stepImpact);
  const lead = issues.sort((a, b) => Number(b.task.status === "blocked") - Number(a.task.status === "blocked")
    || b.held - a.held)[0] ??
    stepImpact(links.find(({ task }) => task.status === "working") ?? links[0]);
  return { ...lead, extra: links.length - 1 };
}

// Keep the triage list (including Next and scroll position) in its original order.
export function rushRequest(room: LiveRoom, views: ReadonlyMap<string, HostView>, pending: TriageItem[]) {
  if (!room || pending.length < 6) return;
  let best: (NonNullable<ReturnType<typeof pendingStep>> & { item: TriageItem }) | undefined;
  for (const item of pending) {
    if (!item.request) continue;
    const step = pendingStep(room, views.get(item.row.serverId), item.row);
    if (step?.task.status === "blocked" && (!best || step.held > best.held)) best = { item, ...step };
  }
  return best;
}

// New goal uses the atomic track path only while a leader is selected.
// Track this session has a fixed sessionKey and a separately editable first step.
export function goalSetup({ kind, sessionKey, fields }: Draft) {
  if (kind === "create" || (kind === "track" && !sessionKey)) return { picking: !!fields.ownerQuery };
}

export function editDraft(draft: Draft, patch: Partial<Draft["fields"]>): Draft {
  const fields = { ...draft.fields, ...patch };
  let { kind } = draft;
  if (goalSetup(draft)) {
    kind = fields.owner ? "track" : "create";
    fields.title = fields.target;
  }
  return { ...draft, kind, edited: true, fields };
}

export function trackingOwner(draft: Draft, hostId: string, rows: Session[]) {
  if (!draft.fields.owner) return;
  const row = ownerOf(draft.fields.owner, hostId, rows);
  if (row && row.key === (draft.sessionKey ?? draft.fields.leaderKey) && canAssign(row, hostId)) return row;
}

// Only called after the shared write validator has disabled submission.
export function linkHint({ kind, fields }: Draft, current?: Task["owner"]) {
  if (kind === "track") {
    const missing = [!fields.target.trim() && "outcome", !fields.leaderKey && !fields.title.trim() && "first step",
      !fields.acceptance.trim() && "acceptance criteria"].filter(Boolean);
    return missing.length ? `Enter the missing fields: ${missing.join(", ")}.` :
      "Use plain text in each field. If saving stays disabled, refresh hosts and select the session again.";
  }
  if (kind === "assign") {
    const { owner } = fields;
    if (owner && owner.agentId === current?.agentId && owner.workspaceId === current.workspaceId) {
      return "Already linked. Choose a different session or unlink this one.";
    }
    return current === undefined ? "Choose an active session or unlink the hidden one." :
      "Choose an active session to link.";
  }
}

export function refreshDraft(draft: Draft, access: RoomAccess, snapshot: Snapshot) {
  const { book, saving, uncertain, warning } = snapshot;
  if (!book || saving || uncertain || warning || draft.proposal ||
      (draft.fields.submitted && snapshot.staleRequest !== draft.requestId) ||
      !access.writable || access.identity !== draft.identity || !access.current() ||
      access.scope.hostId !== book.hostId || access.scope.accountId !== book.accountId ||
      book.revision <= draft.revision) return draft;
  const goalId = draft.goalId ?? `goal_${draft.requestId}`;
  const ids = draft.kind === "track" ? [draft.requestId, `${draft.requestId}_plan`, `${draft.requestId}_assign`] :
    [draft.requestId];
  if (book.events.slice(draft.revision).some(event => event.change.goalId === goalId ||
      ids.includes(event.requestId))) return draft;
  return { ...draft, revision: book.revision,
    fields: draft.fields.submitted ? { ...draft.fields, submitted: false } : draft.fields };
}

type Rpc = {
  read(input: GoalRead): Promise<GoalResult>;
  write(input: GoalWrite): Promise<GoalResult>;
};

const errors = {
  denied: "Goal access denied. Refresh hosts to check access.",
  invalid: "Change rejected. Check the step, dependencies and evidence.",
  owner: "Session unavailable for assignment. Refresh and choose an active session.",
  stale: "Newer changes found. Cancel and reopen this form.",
  limit: "Goal storage limit reached. Nothing saved.",
  unavailable: "Cannot read goals. Refresh hosts to try again.",
};

// Field order is not part of the RPC contract. Nested change values are
// either an ordered dependency list or the scoped pair of owner IDs.
function sameChange(a: GoalWrite["change"], b: GoalWrite["change"]) {
  const keys = [...Object.keys(a), "agentId", "workspaceId"].sort();
  return a.kind === b.kind && JSON.stringify(a, keys) === JSON.stringify(b, keys);
}

function confirm(request: GoalWrite, book: GoalBook, unlinked?: string[]) {
  if (!matchesWriteKind(book, request)) return "conflict";
  for (const [i, expected] of writeEvents(request).entries()) {
    const entry = book.events[request.expectedRevision + i];
    if (entry?.requestId !== expected.requestId) return "conflict";
    const change = entry.change;
    if (change.kind === "assign" && change.owner === null && expected.change.kind === "assign" &&
        change.goalId === expected.change.goalId && change.taskId === expected.change.taskId &&
        !unlinked?.includes(entry.requestId)) return expected.change.owner ? "hidden" : "conflict";
    if (!sameChange(change, expected.change)) return "conflict";
  }
  return "confirmed";
}

// Each observer belongs to exactly one directory lifetime. A write supersedes
// an outstanding read; polling neither overlaps nor replays a mutation.
export function observeBook(access: RoomAccess, rpc: Rpc, publish: (state: Snapshot) => void, resume?: GoalWrite) {
  const { scope } = access;
  const matches = (value: GoalRead) => value.hostId === scope.hostId && value.accountId === scope.accountId;
  let state: Snapshot = {};
  let sequence = 0;
  let stopped = false;
  let reading: Promise<Snapshot | undefined> | undefined;
  // Not part of the published snapshot until a fresh book confirms this scope.
  let pending = resume && access.writable && matches(resume) ? resume : undefined;
  let timer: ReturnType<typeof setTimeout>;
  const update = (next: Snapshot) => { state = next; publish(state); };

  async function run(write?: GoalWrite) {
    if (stopped || state.saving) return;
    if (write && (!access.writable || !matches(write) || !isGoalWrite(write) ||
      write.expectedRevision !== state.book?.revision || (pending && pending !== write))) return;
    const ticket = ++sequence;
    const retry = !!pending;
    const active = () => !stopped && ticket === sequence;
    const unknown = () => update({ ...state, saving: false, uncertain: state.book ? pending : undefined,
      warning: errors.unavailable });
    if (write) {
      reading = undefined;
      pending = write;
      update({ ...state, saving: true, error: undefined, receipt: undefined, directDecision: undefined,
        recordedLink: undefined, staleRequest: undefined });
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!active()) return;
      sequence++;
      reading = undefined;
      if (access.current()) unknown();
      else update({ error: errors.denied });
    }, 20000);
    async function authorized() {
      const valid = access.current() && await access.check();
      if (!active()) return false;
      if (valid && access.current()) return true;
      update({ error: errors.denied });
      return false;
    }
    let reconcile = false;
    try {
      if (!await authorized() || !active()) return;
      let result: GoalResult;
      try {
        result = await (write ? rpc.write(write) : rpc.read(scope));
      } catch {
        result = { ok: false, code: "unavailable" };
      }
      if (!active() || !await authorized() || !active()) return;
      if ((!result.ok && result.code === "denied") || (result.ok && !matches(result.book))) {
        update({ error: errors.denied });
      } else if (!result.ok) {
        if (result.code === "unavailable") unknown();
        else {
          if (write) pending = undefined;
          update({ ...state, saving: false, uncertain: state.book ? pending : undefined, error: errors[result.code],
            staleRequest: result.code === "stale" && !retry ? write?.requestId : undefined });
        }
        reconcile = !!write && (result.code === "stale" || result.code === "unavailable");
      } else {
        const { book, unlinked } = result;
        if (book.revision < (state.book?.revision ?? 0)) { unknown(); return; }
        const goals = project(book);
        const entry = pending && book.events[pending.expectedRevision];
        const confirmation = pending && entry && confirm(pending, book, unlinked);
        const receipt = confirmation === "confirmed" ? pending?.requestId : state.receipt;
        // A grouped track proves the goal and first step. A standalone masked
        // assignment needs a direct successful reply, not just a matching ID.
        const masked = confirmation === "hidden" && (pending?.change.kind === "track" || !!write);
        const recordedLink = masked ? pending?.requestId : state.recordedLink;
        if (entry) pending = undefined;
        update({ book, goals, unlinked, saving: false, receipt, recordedLink,
          directDecision: !retry && write?.change.kind === "decide" && confirmation === "confirmed" ? write : undefined,
          staleRequest: state.staleRequest, uncertain: pending,
          error: confirmation === "confirmed" || masked ? undefined :
            confirmation === "hidden" ? "Link request recorded. The session is not visible." :
            entry ? errors.stale : state.book ? state.error : undefined });
        return { book, goals };
      }
    } catch {
      if (active()) update({ error: errors.unavailable });
    } finally {
      if (active()) {
        clearTimeout(timer);
        reading = undefined;
        if (reconcile) void refresh();
      }
    }
  }
  function refresh() {
    if (stopped || state.saving) return Promise.resolve(undefined);
    return reading ??= run();
  }
  void refresh();
  const interval = setInterval(refresh, 15000);
  return {
    refresh,
    pending: () => pending,
    abandon() {
      if (stopped || state.saving) return;
      pending = undefined;
      update({ ...state, uncertain: undefined });
    },
    save: (request: GoalWrite) => run(request),
    stop() {
      stopped = true;
      clearInterval(interval);
      clearTimeout(timer);
    },
  };
}

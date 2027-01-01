import type { getPaseoClient } from "@getpaseo/plugin/client";
import { selectedQuestion } from "./questions.ts";

// Keep type dependencies inside the host-provided plugin boundary, too.
export type PaseoApi = ReturnType<typeof getPaseoClient>;
export type PaseoAgentListResult = Awaited<ReturnType<PaseoApi["agents"]["list"]>>;
type PaseoAgent = PaseoAgentListResult["entries"][number]["agent"];

export const limit = 200;
export const filters = ["Open", "Attention", "Running", "Waiting", "Idle", "Errors", "All"] as const;
export type Filter = typeof filters[number];
const order = ["Question", "Permission", "Error", "Running", "Waiting", "Starting", "Idle", "Closed", "Unknown"];

// Only the protocol discriminator is safe here. Leave arguments and tool
// names to the native permission form.
function permissionPrompt(request: PaseoAgent["pendingPermissions"][number]) {
  if (request.kind === "plan") return "Review plan";
  if (request.kind === "mode") return "Review mode change";
  switch (request.detail?.type) {
    case "shell": return "Review shell command";
    case "read": return "Review file access";
    case "edit": return "Review file edit";
    case "write": return "Review file write";
    case "search": return "Review search";
    case "fetch": return "Review web request";
    case "worktree_setup": return "Review worktree setup";
    case "sub_agent": return "Review agent request";
    case "plan": return "Review plan";
    default: return "Review permission";
  }
}

function activity(agent: PaseoAgent) {
  const requests = agent.pendingPermissions;
  const question = requests.some(r => r.kind === "question");
  const permission = requests.length > 0;
  const error = agent.status === "error" || !!agent.providerUnavailable;
  const waiting = (agent.waitingOn ?? agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0) > 0;
  const state = question ? "Question" : permission ? "Permission" : error ? "Error"
    : agent.status === "running" ? "Running"
    : waiting ? "Waiting"
    : agent.status === "initializing" ? "Starting"
    : agent.status === "closed" ? "Closed"
    : agent.status === "idle" ? "Idle" : "Unknown";
  // Only the native permission UI should render tool details or commands.
  const occurrences = new Map<string, number>();
  const pending = requests.map(r => {
    const occurrence = occurrences.get(r.id) ?? 0;
    occurrences.set(r.id, occurrence + 1);
    const title = r.kind === "question" ? r.title?.trim() : undefined;
    const label = r.kind === "question" ? "Answer question" : permissionPrompt(r);
    return {
      id: r.id, key: JSON.stringify([r.id, occurrence]),
      kind: r.kind === "question" ? "Question" : "Permission", label,
      // Private identity for selectedQuestion and withdrawal checks only. Display and search use label.
      prompt: r.kind === "question" ? (title && !/^question$/i.test(title) ? title : "Choose an answer")
        : label,
    };
  }).sort((a, b) => a.key.localeCompare(b.key));
  const issue = agent.providerUnavailable
    ? (agent.status === "error" ? "Provider unavailable · Session error" : "Provider unavailable")
    : agent.status === "error" ? "Session error · Cause unknown" : "";
  const reasons = [...pending.map(request => request.label), issue].filter(Boolean);
  return {
    state, cause: reasons.join(" · "), issue, pending, error, attention: permission,
    started: permission || agent.status === "running" ? agent.activeTurn?.startedAt : null,
    status: agent.status, waitingOn: agent.waitingOn, backgroundCount: agent.backgroundWork?.count,
    backgroundRunning: agent.backgroundWork?.runningCount,
    background: agent.background === true, requests: requests.length,
  };
}

function projectRow(serverId: string, { agent, project }: PaseoAgentListResult["entries"][number]) {
  const parentId = agent.labels?.["paseo.parent-agent-id"]?.trim() || undefined;
  const parentHost = agent.labels?.["paseo.parent-server-id"]?.trim();
  return {
    serverId, id: agent.id, provider: agent.provider, title: agent.title?.trim() || "Untitled session",
    project: project?.projectName || "Project unknown", workspace: project?.workspaceName || "Workspace unknown",
    projectKey: project?.projectKey, workspaceId: agent.workspaceId,
    key: JSON.stringify([serverId, agent.id, agent.createdAt, project?.projectKey, agent.workspaceId]),
    created: agent.createdAt, updated: agent.updatedAt, turnId: agent.lastSettledTurnId, activeTurnId: agent.activeTurn?.turnId,
    unsettled: agent.status !== "idle" || !!agent.activeTurn || !!agent.nextTurnPending ||
      !!agent.pendingPermissions.length || !!agent.waitingOn || !!agent.localWaitingOn ||
      !!agent.backgroundWork?.runningCount || !!agent.lastError || !!agent.providerUnavailable ||
      agent.attentionReason === "error" || agent.attentionReason === "permission",
    ...activity(agent),
    // Keep this even when a missing parent or a cycle invalidates the link below.
    worker: !!parentId || !!parentHost || agent.background === true,
    parentId, parentHost: parentHost || serverId,
    gap: parentHost && !parentId ? "Missing parent ID" : "",
  };
}

export type Session = ReturnType<typeof projectRow>;

export function requestStatus(row: Session, compact = false, follow?: ReturnType<typeof requestFollowUp>) {
  if (compact && row.state === "Question") {
    if (follow) return `${follow.kind} cleared · ${follow.here} left · Scroll to review`;
    return row.requests > 1 ? `${row.requests} pending · Scroll to review` : "Scroll before answering";
  }
  if (follow) return `Selected ${follow.kind.toLowerCase()} no longer pending · ${follow.here ? `${follow.here} still pending here` : row.state}`;
  if (!row.requests) return `No pending requests here · ${row.state}`;
  return row.requests > 1 ? `${row.requests} pending requests` : `${row.state} pending`;
}

export function sessions(serverId: string, { entries, pageInfo }: PaseoAgentListResult) {
  const index = new Map<string, Session>();
  const seen = new Set<string>();
  const truncated = pageInfo.hasMore !== false || !!pageInfo.nextCursor || (pageInfo.totalCount ?? 0) > entries.length
    || entries.length > limit;
  let invalidIds = false;
  for (const entry of entries.slice(0, limit)) {
    const { id, archivedAt, internal } = entry.agent;
    if (!id?.trim() || seen.has(id)) {
      invalidIds = true;
      index.delete(id);
      continue;
    }
    seen.add(id);
    if (!internal && archivedAt == null) index.set(id, projectRow(serverId, entry));
  }
  const rows = [...index.values()];
  for (const row of rows) {
    if (!row.parentId) continue;
    const parent = index.get(row.parentId);
    if (row.parentHost !== serverId || !parent || !row.projectKey || parent.projectKey !== row.projectKey) {
      row.gap = "Parent outside this project view";
      row.parentId = undefined;
    }
  }
  // Bound each walk to one page. Remove all links in a cycle, not an arbitrary last edge.
  for (const row of rows) {
    const path = new Set<Session>();
    let node: Session | undefined = row;
    while (node?.parentId) {
      if (path.has(node)) {
        const cycle = [...path];
        for (const member of cycle.slice(cycle.indexOf(node))) {
          member.gap = "Parent label cycle";
          member.parentId = undefined;
        }
        break;
      }
      path.add(node);
      node = index.get(node.parentId);
    }
  }
  const links = rows.some(row => !!row.gap || !row.projectKey);
  const missing = truncated || invalidIds;
  const message = [truncated && "Page may omit sessions", invalidIds && "Skipped missing or duplicate IDs",
    links && "Project or parent links uncertain"].filter(Boolean).join(" · ") || "Active page";
  return { rows, partial: missing || links, missing, links, message };
}

export function isWorker(row: Session) {
  return !!(row.worker || row.background || row.parentId);
}

function matches(row: Session, term: string, hosts?: ReadonlyMap<string, string>) {
  return !term || [row.title, row.project, row.workspace, row.provider, hosts?.get(row.serverId) ?? "",
    row.cause, row.state].some(value => value.toLowerCase().includes(term));
}

export function select(rows: Session[], query: string, filter: Filter, hosts?: ReadonlyMap<string, string>) {
  const term = query.trim().toLowerCase();
  const rank = (row: Session) => !row.attention && (filter === "Open" || row.state === "Error")
    ? order.length : order.indexOf(row.state);
  const sorted = rows.filter(row => {
    if (isWorker(row) && !(row.pending?.length && ["Open", "Attention", "All"].includes(filter))) return false;
    if (filter === "Open" && !row.pending?.length && (row.status === "closed" ||
      (row.status !== "running" && !["Starting", "Waiting"].includes(row.state)))) return false;
    if (filter === "Attention" && !row.pending?.length) return false;
    if (filter === "Errors" && !row.error) return false;
    if (filter === "Running" && row.status !== "running") return false;
    if ((filter === "Waiting" || filter === "Idle") && row.state !== filter) return false;
    return matches(row, term, hosts);
  }).sort((a, b) => rank(a) - rank(b)
    || (a.key ?? "").localeCompare(b.key ?? ""));

  // Open has one lead per host/project, independent of lifecycle transitions.
  const seen = new Set<string>();
  const first: Session[] = [], rest: Session[] = [];
  for (const row of sorted) {
    if (row.attention) {
      first.push(row);
      continue;
    }
    const key = JSON.stringify([row.serverId, row.projectKey, filter === "Open" ? null : row.state]);
    const active = filter === "Open" || row.state === "Running" || row.state === "Waiting" || row.state === "Starting";
    if (active && !seen.has(key)) first.push(row);
    else rest.push(row);
    seen.add(key);
  }
  return first.concat(rest);
}

export type TriageItem = {
  key: string; row: Session; parent?: Session; request?: Session["pending"][number]; position?: number;
};

const requestKey = (row: Session, request: Session["pending"][number]) => JSON.stringify([row.key, request.key]);
export function pickedRequest(row: Session, itemKey?: string) {
  const request = itemKey && row.pending.find(item => requestKey(row, item) === itemKey);
  if (request) return { sessionKey: row.key, id: request.id, kind: request.kind, prompt: request.prompt,
    ambiguous: row.pending.some(item => item !== request && item.id === request.id) };
}

// Make the intent at the press, not when a directory update finds a question.
// It belongs to this pick even if switching pages later remounts its detail.
export function compactPreview(row: Session, picked: ReturnType<typeof pickedRequest>, compact: boolean) {
  if (!compact || !picked || row.pending.length !== 1 || !selectedQuestion(row, picked)) return;
  let fresh = true;
  return (live: Session, stillCompact: boolean) => {
    if (!fresh) return false;
    fresh = false;
    return stillCompact && live.pending.length === 1 && !!selectedQuestion(live, picked);
  };
}

// Absence from the filtered list is not evidence that a request cleared.
// With ambiguous IDs wait for the whole matching set to disappear.
export function requestFollowUp(row: Session, picked: ReturnType<typeof pickedRequest>, list: TriageItem[]) {
  if (!picked || picked.sessionKey !== row.key ||
      row.pending.some(item => !picked.id || !item.id || item.id === picked.id)) return;
  return { kind: picked.kind, here: row.requests, remaining: list.filter(item => item.request).length,
    next: list.find(item => item.request && item.row.key !== row.key) };
}

// Walk only links validated by sessions(). Missing ancestors never promote a worker to root.
export function visibleRoots(rows: Session[]) {
  const index = new Map(rows.map(row => [JSON.stringify([row.serverId, row.id]), row]));
  return (row: Session) => {
    let root = row, remaining = rows.length;
    while (root.parentId) {
      const next = index.get(JSON.stringify([row.serverId, root.parentId]));
      if (!remaining-- || !next || !row.projectKey || next.projectKey !== row.projectKey) return;
      root = next;
    }
    return root !== row && !isWorker(root) ? root : undefined;
  };
}

export type WorkspaceScope = { serverId: string; workspaceId: string };
export const inWorkspace = (row: Session, scope: WorkspaceScope) =>
  row.serverId === scope.serverId && row.workspaceId === scope.workspaceId;

export function pendingElsewhere(rows: Session[], scope: WorkspaceScope, query: string, hosts?: ReadonlyMap<string, string>) {
  return triage(rows, query, "Attention", hosts).filter(item => !inWorkspace(item.row, scope)).length;
}

export function elsewhereSummary(count: number, query: string, missing: boolean) {
  const kind = query.trim() ? `matching request${count === 1 ? "" : "s"}` : "pending";
  return `${count} ${kind} elsewhere${missing ? " · partial pages" : ""}`;
}

export function reviewFinish(follow: ReturnType<typeof requestFollowUp>, { filter, query, count, errors, missing }: {
  filter: Filter; query: string; count?: number; errors: number; missing: boolean;
}) {
  if (!follow || follow.here || follow.remaining || count === undefined || query.trim() ||
      (filter !== "Open" && filter !== "Attention")) return;
  const label = count ? `Show other workspaces · ${count} pending${missing ? " · partial pages" : ""}` : undefined;
  return { label, errors };
}

export function openSummary(count: number) {
  return `${count} open session${count === 1 ? "" : "s"} without requests`;
}

export function runningOverlap(running: TriageItem[]) {
  const pending = running.filter(item => item.request).length;
  return pending ? `Running includes ${pending} pending` : undefined;
}

export function requestWorkspaces(attention: TriageItem[], hosts?: ReadonlyMap<string, string>,
  errors: TriageItem[] = [], waiting: TriageItem[] = []) {
  const groups = new Map<string, WorkspaceScope & {
    key: string; label: string; project: string; count: number; errors: number; waiting: number;
  }>();
  if (attention.length < 6) return [];
  for (const { row, request } of attention) {
    const { serverId, workspaceId, workspace } = row;
    if (!request || !workspaceId?.trim()) continue;
    const key = JSON.stringify([serverId, workspaceId]);
    const group = groups.get(key);
    if (group) group.count++;
    else {
      const host = hosts && hosts.size > 1 ? hosts.get(serverId) : undefined;
      groups.set(key, { key, serverId, workspaceId, project: row.project,
        label: host ? `${workspace} · ${host}` : workspace, count: 1, errors: 0, waiting: 0 });
    }
  }
  // The filters can list one session once per pending decision. Count it once per signal.
  for (const [signal, items] of [["errors", errors], ["waiting", waiting]] as const) {
    const seen = new Set<string>();
    for (const { row } of items) {
      const group = groups.get(JSON.stringify([row.serverId, row.workspaceId]));
      if (!group || seen.has(row.key)) continue;
      seen.add(row.key);
      group[signal]++;
    }
  }
  const result = [...groups.values()].sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
  const counts = new Map<string, number>();
  for (const { label } of result) counts.set(label, (counts.get(label) ?? 0) + 1);
  const used = new Set<string>();
  for (const group of result) {
    if (counts.get(group.label)! > 1) group.label += ` · ${group.project}`;
    const base = group.label;
    for (let n = 2; used.has(group.label); n++) group.label = `${base} (${n})`;
    used.add(group.label);
  }
  return result;
}

// Each decision keeps the agent that owns its chat. A parent is context, never a navigation target.
export function triage(rows: Session[], query: string, filter: Filter, hosts?: ReadonlyMap<string, string>,
  scope?: WorkspaceScope) {
  const root = visibleRoots(rows);
  const items: TriageItem[] = [];
  const term = query.trim().toLowerCase();
  for (const row of select(scope ? rows.filter(row => inWorkspace(row, scope)) : rows, "", filter)) {
    const parent = root(row);
    if (term && !parent?.title.toLowerCase().includes(term) && !matches(row, term, hosts)) continue;
    if (row.pending?.length) {
      row.pending.forEach((request, i) => items.push({
        key: requestKey(row, request), row, parent, request, position: i + 1,
      }));
    } else items.push({ key: row.key, row });
  }
  return items;
}

const previewSize = 2;
type WorkspaceLine = {
  key: string; row: Session; count: number; summary: string; expanded: boolean; toggle: string;
};
export type SessionLine = WorkspaceLine | (TriageItem & { grouped?: boolean });

// Guidance uses the same identity checks even when the sections won't fit.
// Never change the original queue for Next or the operations brief.
export function requestSections(lines: SessionLine[], groups: ReturnType<typeof requestWorkspaces>,
  mode: "display" | "review" = "display") {
  if (groups.length < 2) return;
  const count = groups.reduce((sum, group) => sum + group.count, 0);
  const fits = groups.length <= 6 && count <= 24;
  if (count < 6 || (!fits && mode === "display")) return;
  const sections = groups.map(group => ({ group, items: [] as TriageItem[], permissionsOnly: true }));
  const byKey = new Map(sections.map(section => [section.group.key, section]));
  const remainder: SessionLine[] = [];
  for (const item of lines) {
    if ("summary" in item || !item.request) {
      remainder.push(item);
      continue;
    }
    const { row } = item;
    const section = byKey.get(JSON.stringify([row.serverId, row.workspaceId]));
    if (!section || !row.serverId.trim() || !row.projectKey?.trim() || !row.workspace.trim() ||
        !row.project.trim() || row.workspace === "Workspace unknown" || row.project === "Project unknown") return;
    const first = section.items[0]?.row;
    if (first && (row.workspace !== first.workspace || row.project !== first.project || row.projectKey !== first.projectKey)) return;
    if (item.request.label !== "Review permission") section.permissionsOnly = false;
    section.items.push(item);
  }
  if (sections.some(({ group, items }) => items.length !== group.count)) return;
  const suggested = mode === "review" ? sections.reduce((best, section) =>
    section.group.count > best.group.count ? section : best) : undefined;
  return { sections, remainder, fits, suggested };
}

// A section can be smaller than rushRequest's six-request threshold. Keep
// the same confirmed-blocker ordering, with list order breaking ties.
export function workspaceReview(items: TriageItem[], stepFor: (row: Session) =>
  { task: { status: string }; held: number } | undefined) {
  let first = items[0], held = -1;
  for (const item of items) {
    const step = stepFor(item.row);
    if (step?.task.status === "blocked" && step.held > held) {
      first = item;
      held = step.held;
    }
  }
  return first;
}

// A confirmed blocker always starts globally, even with a workspace suggestion.
export function reviewStart(pending: TriageItem[], grouped: ReturnType<typeof requestSections>, blocked?: TriageItem) {
  if (pending.length < 6) return;
  if (blocked && pending.includes(blocked)) return blocked;
  const first = (grouped?.suggested ?? grouped?.sections[0])?.items[0];
  return (first && pending.find(item => item.key === first.key)) ?? pending[0];
}

// Reuse the directory filters, including their worker exclusions. Count only
// sessions without an inspectable row in the current Open preview.
export function sessionWatch(lines: SessionLine[], errors: TriageItem[], waiting: TriageItem[]) {
  const listed = new Set(lines.filter(line => !("summary" in line)).map(line => line.row.key));
  const hidden = (items: TriageItem[]) => items.filter(item => !item.request && !listed.has(item.row.key))
    .map(item => item.row);
  return { errors: hidden(errors), waiting: hidden(waiting) };
}

export function sessionSignal(row: Session) {
  if (row.error) return row.issue;
  const prefix = row.status === "closed" ? "Closed · " : "";
  if (row.waitingOn) return `${prefix}Waiting on ${row.waitingOn} item${row.waitingOn === 1 ? "" : "s"}`;
  if (row.backgroundRunning) return `${prefix}${row.backgroundRunning} running in background`;
  if (row.backgroundCount) return `${prefix}${row.backgroundCount} background item${row.backgroundCount === 1 ? "" : "s"}`;
  return row.state;
}

const groupPrefix = (host: string) => `workspace:${JSON.stringify(host)}:`;
export function collapseHost(expanded: Set<string>, host: string) {
  const prefix = groupPrefix(host);
  return new Set([...expanded].filter(key => !key.startsWith(prefix)));
}

// Keep triage exhaustive for counts, filters, search and selection. Only the
// unfiltered Open list folds large workspaces, never individual requests.
export function sessionLines(items: TriageItem[], filter: Filter, query: string,
  expanded: ReadonlySet<string>): SessionLine[] {
  if (filter !== "Open" || query.trim() || items.length <= 8) return items;
  const lines: SessionLine[] = [];
  const groups = new Map<string, TriageItem[]>();
  for (const item of items) {
    if (item.request) {
      lines.push(item);
      continue;
    }
    const { serverId, projectKey, workspaceId, project, workspace } = item.row;
    const key = groupPrefix(serverId) + JSON.stringify([projectKey ?? project, workspaceId ?? workspace]);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  // Map iteration preserves the lead order from Open, independent of state and time.
  for (const [key, group] of groups) {
    const count = group.length;
    if (count <= 4) {
      lines.push(...group);
      continue;
    }
    const open = expanded.has(key);
    const waiting = group.filter(item => item.row.state === "Waiting");
    const firstWait = group.find((item, index) => index >= previewSize && item.row.state === "Waiting") ?? waiting[0];
    const counts = ["Running", "Starting", "Error"].map(state => {
      const n = group.filter(item => item.row.state === state).length;
      return n ? `${n} ${state.toLowerCase()}${state === "Error" && n > 1 ? "s" : ""}` : null;
    });
    const summary = firstWait ? `${waiting.length} waiting · ${firstWait.row.title} · ${count} open`
      : counts.filter(Boolean).join(" · ");
    lines.push({ key, row: group[0].row, count, summary, expanded: open,
      toggle: open ? "Show fewer" : `Show ${count - previewSize} more` });
    if (open) lines.push(...group);
    else for (const item of group.slice(0, previewSize)) lines.push({ ...item, grouped: true });
  }
  return lines;
}

export function sourceTitle({ row, parent }: Pick<TriageItem, "row" | "parent">) {
  return parent ? `${row.title} · for ${parent.title}` : isWorker(row) ? `Worker · ${row.title}` : row.title;
}

export function requestProvenance(parent?: string, goal?: string) {
  if (parent && parent === goal) return { goal: `Parent and goal · ${goal}` };
  return { ...(parent && { parent: `For ${parent}` }), ...(goal && { goal }) };
}

export function elapsed(start: string | null | undefined, now: number) {
  const minutes = Math.floor((now - Date.parse(start ?? "")) / 60000);
  if (!Number.isFinite(minutes) || minutes < 0) return null;
  if (minutes < 1) return "<1 min";
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function turnTime(row: Session, now: number) {
  const duration = elapsed(row.started, now);
  return duration && row.requests ? `Turn ${duration}` : duration;
}

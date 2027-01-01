import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { isGoalRead, isGoalWrite, type GoalRead, type GoalResult, type Task } from "../shared/goals.ts";
import { replyControl } from "./reply.ts";
import { accessBook } from "./storage.ts";

type Host = Pick<PluginServerContext, "host" | "dataDir">;
const denied = { ok: false, code: "denied" } as const;

async function allowed(server: Host, context: PluginHandlerContext, scope: GoalRead, write: boolean) {
  try {
    const matches = (actor: Pick<typeof context.account, "id" | "service" | "permissions">) =>
      actor.id === scope.accountId && actor.service === false && Array.isArray(actor.permissions) &&
      actor.permissions.includes("daemon.manage") && actor.permissions.includes("workspace.read") &&
      (!write || actor.permissions.includes("workspace.write"));
    const caller = () => server.host.id === scope.hostId && matches(context.account) &&
      context.origin.agentId === undefined && context.origin.scheduleId === undefined;
    return caller() && matches((await context.paseo.access.status()).currentAccount) && caller();
  } catch {
    return false;
  }
}

async function directory(context: PluginHandlerContext, includeClosed: boolean) {
  const visible = new Map<string, string | null>();
  try {
    const { entries } = await context.paseo.agents.list({
      scope: "active", includeBackground: true, page: { limit: 200 },
      sort: [{ key: "status_priority", direction: "asc" }, { key: "created_at", direction: "desc" }],
    });
    if (Array.isArray(entries) && entries.length <= 200) {
      for (const { agent } of entries) {
        const active = !agent.internal && agent.archivedAt == null &&
          (["initializing", "running", "idle", "error"].includes(agent.status) ||
            (includeClosed && agent.status === "closed"));
        visible.set(agent.id, !visible.has(agent.id) && active ? agent.workspaceId ?? null : null);
      }
    }
  } catch {
    visible.clear();
  }
  return visible;
}

// Notes are account-wide. Assignment IDs, including old ones, follow this
// caller's active directory page. Never rewrite the persisted event stream.
async function scopedResult(server: Host, context: PluginHandlerContext, result: GoalResult,
  write: boolean): Promise<GoalResult> {
  if (!result.ok) return result;
  const unlinked = result.book.events.filter(({ change }) => change.kind === "assign" && !change.owner)
    .map(entry => entry.requestId);
  const metadata = unlinked.length ? { unlinked } : {};
  if (!result.book.events.some(({ change }) => change.kind === "assign" && change.owner)) {
    return { ...result, ...metadata };
  }
  const visible = await directory(context, true);
  if (!await allowed(server, context, result.book, write)) {
    // A write already committed. Disclose nothing, but allow reconciliation.
    return write ? { ok: false, code: "unavailable" } : denied;
  }
  const book = structuredClone(result.book);
  for (const { change } of book.events) {
    if (change.kind === "assign" && change.owner &&
        visible.get(change.owner.agentId) !== change.owner.workspaceId) change.owner = null;
  }
  return { ok: true, book, ...metadata };
}

async function visibleOwner({ paseo }: PluginHandlerContext, owner: NonNullable<Task["owner"]>) {
  try {
    const { agentId, workspaceId } = owner;
    const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (!agent || agent.id !== agentId || agent.workspaceId !== workspaceId || agent.internal ||
        agent.archivedAt != null || !["initializing", "running", "idle", "error"].includes(agent.status)) {
      return false;
    }
    const workspace = await paseo.workspaces.ref(workspaceId).refresh();
    return workspace?.id === workspaceId && !workspace.internal && workspace.archivingAt == null;
  } catch {
    return false;
  }
}

// This is the only privileged entry point. The caller-scoped API and identity
// must come from the handler, never from a cached client or plugin principal.
export function goalControl(server: Host) {
  async function current(scope: GoalRead, context: PluginHandlerContext): Promise<GoalResult> {
    if (!await allowed(server, context, scope, false)) return denied;
    return accessBook(server.dataDir, scope);
  }
  async function read(request: unknown, context: PluginHandlerContext): Promise<GoalResult> {
    if (!isGoalRead(request)) return { ok: false, code: "invalid" };
    return scopedResult(server, context, await current({ ...request }, context), false);
  }
  return {
    read,
    reply: replyControl(read, current),
    async write(request: unknown, context: PluginHandlerContext): Promise<GoalResult> {
      if (!isGoalWrite(request)) return { ok: false, code: "invalid" };
      const input = structuredClone(request);
      if (!await allowed(server, context, input, true)) return denied;
      const { change } = input;
      let ownerVisible = true;
      if ((change.kind === "assign" || change.kind === "track") && change.owner) {
        ownerVisible = await visibleOwner(context, change.owner);
        if (ownerVisible && change.kind === "track") {
          ownerVisible = (await directory(context, false)).get(change.owner.agentId) === change.owner.workspaceId;
        }
        if (!await allowed(server, context, input, true)) return denied;
      }
      return scopedResult(server, context, accessBook(server.dataDir, input, { input, ownerVisible }), true);
    },
  };
}

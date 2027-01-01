import { createHash } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { project, type GoalRead, type GoalResult } from "../shared/goals.ts";
import { isProposalTitle, isReplyId, isReplyRequest, isReplyText,
  type ReplyRequest, type ReplyResult } from "../shared/reply.ts";

type Read = (scope: GoalRead, context: PluginHandlerContext) => Promise<GoalResult>;
type Handle = ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>;
type Page = Awaited<ReturnType<Handle["timeline"]["refetch"]>>;
type Owner = ReplyRequest["owner"];
const unsettled = { ok: false, code: "unsettled" } as const;
const stale = { ok: false, code: "stale" } as const;
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function settled(agent: Page["agent"], owner: Owner) {
  if (!agent || agent.id !== owner.agentId || agent.workspaceId !== owner.workspaceId ||
      agent.internal || agent.archivedAt != null || agent.status !== "idle" || agent.waitingOn !== 0 ||
      agent.localWaitingOn || agent.backgroundWork?.runningCount || agent.activeTurn != null ||
      agent.nextTurnPending || !Array.isArray(agent.pendingPermissions) || agent.pendingPermissions.length ||
      agent.lastError || agent.providerUnavailable || agent.attentionReason === "error" ||
      agent.attentionReason === "permission" || !isReplyId(agent.lastSettledTurnId) ||
      !agent.createdAt || !agent.updatedAt) return null;
  return { turnId: agent.lastSettledTurnId, createdAt: agent.createdAt, updatedAt: agent.updatedAt };
}

function finalReply(page: Page, owner: Owner) {
  const { entries, window, epoch, startCursor, endCursor } = page;
  const agent = settled(page.agent, owner);
  if (!agent || page.agentId !== owner.agentId || page.direction !== "tail" || page.projection !== "projected" ||
      page.gap !== false || page.reset !== false || page.staleCursor !== false || page.hasNewer !== false ||
      typeof page.hasOlder !== "boolean" ||
      page.error !== null || page.retirements?.length || !isReplyId(epoch) ||
      !Array.isArray(entries) || !entries.length || entries.length > 8 ||
      !Number.isSafeInteger(window.minSeq) || window.minSeq < 0 ||
      !Number.isSafeInteger(window.nextSeq) || window.nextSeq !== window.maxSeq + 1 ||
      startCursor?.epoch !== epoch || startCursor.seq < window.minSeq ||
      endCursor?.epoch !== epoch || endCursor.seq !== window.maxSeq) return null;
  const last = entries.at(-1)!;
  if (last.turnId !== agent.turnId || last.seqEnd !== window.maxSeq ||
      last.item.type !== "assistant_message" || !isReplyText(last.item.text)) return null;
  // Even a user message can steer an existing turn. Require a different
  // tagged predecessor or the start of history, not just the start of a page.
  const first = entries.findIndex(row => row.turnId === agent.turnId);
  if (first === 0) {
    if (page.hasOlder || startCursor.seq !== window.minSeq || window.minSeq !== 1) return null;
  } else if (!isReplyId(entries[first - 1].turnId)) return null;
  let next = startCursor.seq;
  for (const [index, row] of entries.entries()) {
    if (!Number.isSafeInteger(row.seqStart) || !Number.isSafeInteger(row.seqEnd) ||
        row.seqStart !== next || row.seqEnd < row.seqStart ||
        (index >= first && row.turnId !== agent.turnId) ||
        (row !== last && row.turnId === agent.turnId &&
          (row.item.type === "error" || row.item.type === "assistant_message"))) return null;
    next = row.seqEnd + 1;
  }
  return { ...agent, epoch, seqEnd: last.seqEnd, text: last.item.text };
}

export function replyControl(read: Read, current: Read) {
  return async (request: unknown, context: PluginHandlerContext): Promise<ReplyResult> => {
    if (!isReplyRequest(request)) return { ok: false, code: "invalid" };
    const input = structuredClone(request);
    const { hostId, accountId, goalId, taskId, owner, expectedRevision: revision } = input;
    const scope = { hostId, accountId };
    const { paseo } = context;

    // The directory, exact-ID lookups and live authority are independent.
    // Re-read the book after all visibility awaits, on both sides of the tail.
    async function snapshot() {
      const visible = await read(scope, context);
      if (!visible.ok) return visible;
      if (visible.book.revision !== revision) return stale;
      const assigned = project(visible.book).find(g => g.goalId === goalId)
        ?.tasks.find(t => t.taskId === taskId)?.owner;
      if (assigned?.agentId !== owner.agentId || assigned.workspaceId !== owner.workspaceId) {
        return { ok: false, code: "owner" } as const;
      }
      const workspace = await paseo.workspaces.ref(owner.workspaceId).refresh();
      if (!workspace || workspace.id !== owner.workspaceId || workspace.internal || workspace.archivingAt != null ||
          ("archivedAt" in workspace && workspace.archivedAt != null)) return { ok: false, code: "owner" } as const;
      const handle = paseo.agents.ref(owner.agentId);
      const agent = settled((await handle.refresh())?.agent ?? null, owner);
      if (!agent) return unsettled;
      const fresh = await current(scope, context);
      if (!fresh.ok) return fresh;
      if (fresh.book.revision !== revision) return stale;
      return { ok: true, handle, ...agent } as const;
    }

    try {
      const before = await snapshot();
      if (!before.ok) return before;
      const reply = finalReply(await before.handle.timeline.refetch({ direction: "tail", limit: 8 }), owner);
      if (!reply) return unsettled;
      const after = await snapshot();
      if (!after.ok) return after;
      if (![before, after].every(s => s.turnId === reply.turnId && s.createdAt === reply.createdAt &&
          s.updatedAt === reply.updatedAt)) return stale;
      const source = { ok: true, hostId, accountId, goalId, taskId, owner, revision,
        turnId: reply.turnId, epoch: reply.epoch, seqEnd: reply.seqEnd,
        checkedAt: Date.now(), replySha256: sha256(reply.text) } as const;
      if (input.mode === "compare") {
        return { ...source, mode: "compare", match: input.expectedText === reply.text,
          expectedSha256: sha256(input.expectedText) };
      }
      const prefix = "factory-step: ";
      const title = reply.text.slice(prefix.length);
      return reply.text.startsWith(prefix) && isProposalTitle(title)
        ? { ...source, mode: "proposal", title } : { ok: false, code: "not_proposal" };
    } catch {
      return { ok: false, code: "unavailable" };
    }
  };
}

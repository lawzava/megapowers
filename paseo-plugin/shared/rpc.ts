import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { isGoalRead, isGoalResult, isGoalWrite, type GoalRead, type GoalResult,
  type GoalWrite } from "./goals.ts";
import { isProposalTitle, isReplyId, isReplyRequest, type ReplyRequest } from "./reply.ts";

const output = z.custom<GoalResult>(isGoalResult);
export const readGoals = defineRpc({
  name: "goals.read", permissions: ["daemon.manage"], input: z.custom<GoalRead>(isGoalRead), output,
});
export const writeGoals = defineRpc({
  name: "goals.write", permissions: ["daemon.manage"], input: z.custom<GoalWrite>(isGoalWrite), output,
});

const id = z.custom<string>(isReplyId);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const source = { ok: z.literal(true), hostId: id, accountId: id, goalId: id, taskId: id,
  owner: z.object({ agentId: id, workspaceId: id }).strict(), revision: z.number().int().nonnegative(),
  turnId: id, epoch: id, seqEnd: z.number().int().nonnegative(), checkedAt: z.number().int().positive(),
  replySha256: digest };
export const checkReply = defineRpc({
  name: "goals.reply", permissions: ["daemon.manage"], input: z.custom<ReplyRequest>(isReplyRequest),
  output: z.union([
    z.object({ ...source, mode: z.literal("compare"), match: z.boolean(), expectedSha256: digest }).strict(),
    z.object({ ...source, mode: z.literal("proposal"), title: z.custom<string>(isProposalTitle) }).strict(),
    z.object({ ok: z.literal(false), code: z.enum(["invalid", "denied", "owner", "stale", "limit",
      "unavailable", "unsettled", "not_proposal"]) }).strict(),
  ]),
});

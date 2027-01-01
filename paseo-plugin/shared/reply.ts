import { isGoalRead, type GoalRead, type Task } from "./goals.ts";

type Target = GoalRead & { goalId: string; taskId: string; owner: NonNullable<Task["owner"]> };
export type ReplyRequest = Target & { expectedRevision: number } & (
  | { mode: "compare"; expectedText: string }
  | { mode: "proposal" }
);
type Source = Target & { ok: true; revision: number; checkedAt: number; turnId: string;
  epoch: string; seqEnd: number; replySha256: string };
export type ReplyResult =
  | (Source & { mode: "compare"; match: boolean; expectedSha256: string })
  | (Source & { mode: "proposal"; title: string })
  | { ok: false; code: "invalid" | "denied" | "owner" | "stale" | "limit" | "unavailable" |
      "unsettled" | "not_proposal" };

// Bound both operands in UTF-16 code units. Reject lone surrogates: UTF-8
// encoding would silently replace them before hashing.
export const isReplyText = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 8192 && !!v.trim() && !/\p{Cs}/u.test(v);
export const isProposalTitle = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 512 && v.trim() === v &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(v);
export const isReplyId = (v: unknown): v is string => typeof v === "string" &&
  v.length <= 512 && /^[^\s\p{Cc}\p{Cf}\p{Cs}]+$/u.test(v);

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function isReplyRequest(value: unknown): value is ReplyRequest {
  const keys = ["hostId", "accountId", "goalId", "taskId", "owner", "expectedRevision", "mode"];
  const id = (v: unknown) => typeof v === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(v);
  if (!(exact(value, keys) && value.mode === "proposal") &&
      !(exact(value, [...keys, "expectedText"]) && value.mode === "compare" && isReplyText(value.expectedText))) {
    return false;
  }
  const { hostId, accountId, goalId, taskId, owner, expectedRevision } = value;
  return isGoalRead({ hostId, accountId }) && id(goalId) && id(taskId) &&
    exact(owner, ["agentId", "workspaceId"]) && isReplyId(owner.agentId) && isReplyId(owner.workspaceId) &&
    typeof expectedRevision === "number" && Number.isSafeInteger(expectedRevision) &&
    expectedRevision >= 0 && expectedRevision <= 2048;
}

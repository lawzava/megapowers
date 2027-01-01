import type { PaseoAgentListResult, Session, pickedRequest } from "./sessions.ts";

type Option = { label: string; description?: string; preview?: string };
export type Question = {
  header: string; question: string; options: Option[]; multiSelect: boolean; freeform: boolean;
};
export type Picked = ReturnType<typeof pickedRequest>;

// Only directory metadata here. A session link without a request is unambiguous
// only when the native chat has a single pending card.
export function selectedQuestion(row: Session, picked: Picked) {
  if (picked && (picked.sessionKey !== row.key || picked.kind !== "Question" || picked.ambiguous)) return;
  const matches = picked ? row.pending.filter(item => item.id === picked.id) : row.pending;
  const request = matches[0];
  if (matches.length !== 1 || request.kind !== "Question" || typeof request.id !== "string" ||
      !request.id.trim() || (picked && request.prompt !== picked.prompt)) return;
  return request;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Project only the display fields of Paseo 0.23.2's question form. Never
// salvage individual choices from a malformed form or render its raw input.
function parse(input: unknown) {
  if (!record(input)) return;
  const raw = input.questions;
  if (!Array.isArray(raw) || !raw.length) return;
  const result: Question[] = [];
  for (const q of raw) {
    if (!record(q) || typeof q.question !== "string" || !q.question.trim() ||
        typeof q.header !== "string" || !Array.isArray(q.options)) return;
    for (const flag of [q.multiSelect, q.allowOther, q.isOther]) {
      if (flag != null && typeof flag !== "boolean") return;
    }
    const options: Option[] = [];
    for (const item of q.options) {
      if (!record(item) || typeof item.label !== "string" || !item.label.trim()) return;
      const option: Option = { label: item.label };
      for (const key of ["description", "preview"] as const) {
        const text = item[key];
        if (text == null) continue;
        if (typeof text !== "string") return;
        option[key] = text;
      }
      options.push(option);
    }
    result.push({ question: q.question, header: q.header, options, multiSelect: q.multiSelect === true,
      freeform: !options.length || q.allowOther === true || q.isOther === true });
  }
  return result;
}

// Called only for a freshly checked page, never from the subscription.
export function readQuestion(page: PaseoAgentListResult, row: Session, id: string) {
  const entries = page.entries.filter(entry => entry.agent.id === row.id);
  if (entries.length !== 1) return;
  const requests = entries[0].agent.pendingPermissions.filter(request => request.id === id);
  if (requests.length === 1 && requests[0].kind === "question") return parse(requests[0].input);
}

// Only the observed native single-choice format is evidence. Do not copy
// descriptions, previews, tool input or arbitrary answer text into the detail.
function singleChoice(input: unknown, provider: string) {
  if (!record(input) || Object.keys(input).some(key => key !== "questions" && key !== "answers") ||
      !Array.isArray(input.questions) || input.questions.length !== 1) return;
  const q = input.questions[0];
  if (!record(q) || (q.multiSelect !== undefined && q.multiSelect !== false) ||
      Object.keys(q).some(key => !["header", "question", "options", "allowOther", "multiSelect"].includes(key)) ||
      (q.allowOther !== undefined && typeof q.allowOther !== "boolean") ||
      typeof q.header !== "string" || !q.header.trim() || q.header.length > 100 ||
      typeof q.question !== "string" || !q.question.trim() || q.question.length > 500 ||
      q.header === q.question || !Array.isArray(q.options) || !q.options.length || q.options.length > 32) return;
  const labels: string[] = [];
  const seen = new Set<string>();
  const values = provider === "opencode" && q.multiSelect === false &&
    q.options.some(option => record(option) && Object.hasOwn(option, "value"));
  for (const option of q.options) {
    // Restrict receipts to short display titles, never CLI syntax or lowercase commands.
    if (!record(option) || typeof option.label !== "string" || option.label.length > 64 ||
        Object.keys(option).some(key => !["label", "description", "preview"].includes(key) && !(values && key === "value")) ||
        (values && option.value !== option.label) ||
        (option.description !== undefined && typeof option.description !== "string") ||
        (option.preview !== undefined && typeof option.preview !== "string") ||
        !/^[\p{Lu}\p{Lo}\p{N}][\p{L}\p{N}]*(?:(?:[ '-]|, )[\p{L}\p{N}]+)*(?: \(Recommended\))?$/u.test(option.label) ||
        seen.has(option.label.toLowerCase())) return;
    seen.add(option.label.toLowerCase());
    labels.push(option.label);
  }
  return { header: q.header, question: q.question, allowOther: q.allowOther === true, labels, values };
}

type Request = PaseoAgentListResult["entries"][number]["agent"]["pendingPermissions"][number];
const requestFields = ["id", "kind", "name", "provider", "title", "input"];
const claudeFields = [...requestFields, "description", "metadata", "suggestions"];

function providerQuestion(request: Request, form: NonNullable<ReturnType<typeof singleChoice>>) {
  if (request.provider === "opencode") {
    // v1's opencode_question metadata selects a comma-splitting adapter.
    // v2 preserves an option value only when it is identical to the label.
    return request.name === "question" && Object.keys(request).every(key => requestFields.includes(key)) &&
      (!form.values || form.allowOther);
  }
  if (request.provider !== "claude" || request.name !== "AskUserQuestion" || !form.allowOther ||
      !/^permission-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request.id) ||
      request.title !== form.question || request.description !== form.labels.join(" / ") ||
      Object.keys(request).some(key => !claudeFields.includes(key))) return false;
  const { suggestions, metadata } = request;
  if (Object.hasOwn(request, "suggestions") && (!Array.isArray(suggestions) || suggestions.length !== 0)) return false;
  if (!Object.hasOwn(request, "metadata")) return true;
  return record(metadata) && Object.keys(metadata).length === 1 && Object.hasOwn(metadata, "toolUseId") &&
    typeof metadata.toolUseId === "string" && metadata.toolUseId.length <= 256 && !!metadata.toolUseId.trim();
}

// Stricter than a read-only projection or a receipt. Keep the complete identity
// private to the selected watcher. No defaults, preview markup or opaque values.
export function replyForm(page: PaseoAgentListResult, row: Session, id: string) {
  if (page.entries.length > 200) return;
  const entries = page.entries.filter(entry => entry.agent.id === row.id);
  if (entries.length !== 1) return;
  const { agent, project } = entries[0];
  const [request] = agent.pendingPermissions;
  if (agent.pendingPermissions.length !== 1 || request.id !== id || !id.trim() || id !== id.trim() || id.length > 256 ||
      request.kind !== "question" || request.provider !== agent.provider ||
      agent.status !== "running" || agent.providerUnavailable ||
      agent.nextTurnPending || agent.attentionReason === "error" ||
      !agent.activeTurn?.turnId?.trim() || !agent.createdAt?.trim() || !agent.workspaceId?.trim() ||
      !project?.projectKey?.trim() || !project.projectName?.trim() || !project.workspaceName?.trim() ||
      !agent.title?.trim() || !request.title?.trim() || request.title.length > 500) return;
  const input = request.input;
  if (!record(input) || Object.hasOwn(input, "answers")) return;
  const form = singleChoice(input, request.provider);
  if (!form || form.labels.length < 2 || form.labels.length > 8 || !providerQuestion(request, form)) return;
  const names = form.labels.map(label => label.normalize("NFKC").replace(/ \(Recommended\)$/, "").toLowerCase());
  if (names.some(name => /^other\b/.test(name)) || new Set(names).size !== names.length) return;
  const plain = (text: unknown): text is string => typeof text === "string" && !!text &&
    text === text.trim() && text.length <= 500 && !/[\p{Cc}\p{Cf}<>`]/u.test(text);
  if (![form.header, form.question].every(text => plain(text) && !(text in Object.prototype))) return;
  const questions = input.questions;
  if (!Array.isArray(questions) || !questions[0].options.every((option: Record<string, unknown>) =>
    !Object.hasOwn(option, "preview") && plain(option.description))) return;
  const key = JSON.stringify([row.key, agent.provider, agent.title, project.projectName, project.workspaceName,
    agent.activeTurn, agent.lastSettledTurnId, request]);
  return { key, questions, form };
}

export function choiceSource(page: PaseoAgentListResult, row: Session, id: string) {
  const entries = page.entries.filter(entry => entry.agent.id === row.id);
  if (entries.length !== 1) return;
  const agent = entries[0].agent;
  const requests = agent.pendingPermissions.filter(request => request.id === id);
  if (requests.length !== 1 || requests[0].kind !== "question" || !requests[0].provider?.trim()) return;
  if (agent.provider !== requests[0].provider && !agent.provider.startsWith(`${requests[0].provider}/`)) return;
  const input = requests[0].input;
  if (!record(input) || Object.hasOwn(input, "answers")) return;
  const form = singleChoice(input, requests[0].provider);
  if (form) return { provider: requests[0].provider, turn: agent.activeTurn?.turnId, form };
}

export function recordedChoice(resolution: unknown, source: NonNullable<ReturnType<typeof choiceSource>>,
  expectedQuestions?: string) {
  if (!record(resolution) || resolution.behavior !== "allow" || !record(resolution.updatedInput) ||
      Object.keys(resolution).some(key => key !== "behavior" && key !== "updatedInput")) return;
  const input = resolution.updatedInput;
  const form = singleChoice(input, source.provider);
  if (!form || JSON.stringify(form) !== JSON.stringify(source.form)) return;
  if (expectedQuestions && JSON.stringify(input.questions) !== expectedQuestions) return;
  const answers = input.answers;
  if (!record(answers) || Object.keys(answers).length !== 2 ||
      !Object.hasOwn(answers, form.header) || !Object.hasOwn(answers, form.question)) return;
  return source.form.labels.find(label => answers[form.header] === label && answers[form.question] === label);
}

import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { isGoalWrite, type Goal, type GoalWrite, type Task } from "../shared/goals.ts";
import { currentOwner, goalSetup, linkHint, trackingOwner } from "./book.ts";
import { Action, useRoom, type Draft } from "./room-context.tsx";
import { canAssign, draftNotice, ownerOf, prerequisites } from "./room.ts";
import type { Session } from "./sessions.ts";

const headings = {
  track: "Track this session",
  create: "New goal", revise: "Revise goal", plan: "Add step", assign: "Link session",
  declare: "Record status", decide: "Record decision", check: "Operator check", review: "Operator review",
};
const submit = {
  track: "Create goal and link session",
  create: "Create goal", revise: "Save revision", plan: "Save step", assign: "Save link",
  declare: "Save status", decide: "Save decision", check: "Save check", review: "Save review",
};
type Assignment = Task["owner"];

function Picker({ selection, pick, locked, query, setQuery, canUnlink }: {
  selection?: Assignment; pick(next: Assignment, key?: string): void; locked: boolean; canUnlink: boolean;
  query: string; setQuery(value: string): void;
}) {
  const { s, rows, access: { scope }, theme: { colors: c }, incomplete, labels } = useRoom();
  const [limit, setLimit] = useState(8);
  const sessions = rows.filter(row => canAssign(row, scope.hostId) &&
    `${row.title} ${row.workspace} ${row.project} ${row.provider}`.toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    <Text style={s.body}>Host: {labels.get(scope.hostId)} · Active, visible sessions only. Linking sends no message.</Text>
    {incomplete && <Text style={s.caption}>Directory incomplete. Refresh hosts to check visibility.</Text>}
    <TextInput value={query} onChangeText={text => { setQuery(text); setLimit(8); }}
      style={[s.search, { flexBasis: "auto", flexGrow: 0 }]}
      accessibilityLabel="Find owner session"
      placeholder="Find session, project or workspace" placeholderTextColor={c.foregroundMuted} editable={!locked} />
    {canUnlink && <Action label="Unlink session" icon={selection === null ? "CircleCheck" : "Unlink"}
      selected={selection === null} disabled={locked} press={() => pick(null)} />}
    {!sessions.length && <Text style={s.caption}>No matching active sessions.</Text>}
    {sessions.slice(0, limit).map(row => {
      const selected = row.id === selection?.agentId && row.workspaceId === selection.workspaceId;
      return <Pressable key={row.key} accessibilityRole="button" disabled={locked} accessibilityState={{ selected }}
        onPress={() => pick({ agentId: row.id, workspaceId: row.workspaceId! }, row.key)}
        style={({ pressed }) => [s.line, s.row, (pressed || selected) && s.active]}>
        <Icon name={selected ? "CircleCheck" : "Circle"} size={18} color={selected ? c.accent : c.foregroundMuted} />
        <View style={s.fill}>
          <Text style={s.strong}>{row.title}</Text>
          <Text style={s.caption}>{row.project} · {row.workspace} · {row.provider} · {row.state}</Text>
        </View>
      </Pressable>;
    })}
    {sessions.length > limit && <Action label={`More sessions · ${sessions.length - limit} left`}
      press={() => setLimit(limit + 20)} />}
  </>;
}

export function Editor({ draft, goal, task, update, cancel, save, abandon, recipient }: {
  draft: Draft; goal?: Goal; task?: Task; update(fields: Partial<Draft["fields"]>): void;
  cancel(): void; save(write: GoalWrite, prepare?: boolean): void; abandon(): void; recipient?: Session;
}) {
  const { kind, requestId, revision, fields } = draft;
  const { s, access: { scope }, rows, book, snapshot, theme: { colors: c }, labels, refresh } = useRoom();
  const { target, acceptance, title, dependsOn, search, owner, status, artifact, reason,
    evidence, check, review, submitted, ownerQuery } = fields;
  const set = <K extends keyof Draft["fields"],>(key: K) =>
    (value: Draft["fields"][K]) => update({ [key]: value });
  const [attempted, setAttempted] = useState(false);
  const setup = goalSetup(draft);
  const [picking, setPicking] = useState(setup?.picking ?? false);
  function togglePicker() {
    if (picking && ownerQuery) update({ ownerQuery: "" });
    setPicking(!picking);
  }
  const { saving, uncertain, error } = snapshot;
  const locked = !!saving || !!uncertain;
  const stale = revision !== book.revision;
  const notice = !submitted && !stale && snapshot.staleRequest === requestId
    ? "Not saved. Another goal changed. Review your edits and save again."
    : draftNotice(submitted, error, stale ? book.revision : undefined);
  const id = { goalId: draft.goalId ?? `goal_${requestId}` };
  const step = { ...id, taskId: draft.taskId ?? `step_${requestId}` };
  const selected = owner && ownerOf(owner, scope.hostId, rows);
  const canLink = owner === null || (selected && canAssign(selected, scope.hostId));
  const canTrack = kind === "track" && !!trackingOwner(draft, scope.hostId, rows) && !snapshot.warning;
  const current = kind === "assign" && goal && task ? currentOwner(goal, task.taskId, snapshot.unlinked) : undefined;
  const linked = current && ownerOf(current, scope.hostId, rows);
  const unchanged = current === owner || (!!owner && current?.agentId === owner.agentId &&
    current.workspaceId === owner.workspaceId);
  function change(): GoalWrite["change"] | undefined {
    switch (kind) {
      case "track": return canTrack && owner ? { kind, ...step, target, acceptance, title, owner } : undefined;
      case "create": return { kind, ...id, target, acceptance };
      case "revise": return { kind, ...id, target, acceptance, reason, evidence };
      case "plan": return { kind, ...step, title, dependsOn, reason };
      case "assign": return owner !== undefined && canLink && !unchanged ? { kind, ...step, owner } : undefined;
      case "declare": return { kind, ...step, status, reason: status === "blocked" ? reason : null,
        artifact: status === "done" ? artifact : null };
      case "decide": return { kind, ...step, reason };
      case "check": return check && { kind, ...step, result: check, artifact, evidence };
      case "review": return review && { kind, ...step, result: review, artifact, evidence };
    }
  }
  function send(prepare = false) {
    if (locked || stale) return;
    const request = { ...scope, expectedRevision: revision, requestId, change: change() };
    setAttempted(true);
    if (isGoalWrite(request)) {
      update({ submitted: true });
      save(request, prepare);
    }
  }
  function field(label: string, value: string, update: (next: string) => void, multiline = true, placeholder?: string) {
    return <View style={{ gap: 5 }}>
      <Text style={s.strong}>{label}</Text>
      <TextInput value={value} onChangeText={update} editable={!locked} accessibilityLabel={label}
        multiline={multiline} maxLength={multiline ? 2048 : 512} placeholder={placeholder} placeholderTextColor={c.foregroundMuted}
        style={[s.search, { flexBasis: "auto", flexGrow: 0 }, multiline &&
          { minHeight: 88, textAlignVertical: "top", paddingVertical: 10 }]} />
    </View>;
  }
  function options<T extends string>(choices: readonly T[], value: T | undefined, update: (value: T) => void) {
    return <View style={[s.line, { flexWrap: "wrap" }]}>
      {choices.map(option => <Action key={option} selected={option === value} disabled={locked}
        label={option[0].toUpperCase() + option.slice(1)} icon={option === value ? "CircleCheck" : "Circle"}
        press={() => update(option)} />)}
    </View>;
  }
  const valid = isGoalWrite({ ...scope, expectedRevision: revision, requestId, change: change() });
  const hint = !locked && !stale && !valid && (kind === "assign" || canTrack) && linkHint(draft, current);
  const choices = kind === "plan" && goal ? prerequisites(goal, task?.taskId) : [];
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={[s.content,
    { width: "100%", maxWidth: 720, alignSelf: "center", gap: 12, paddingTop: 16 }]}>
    <View style={s.line}>
      <Text style={[s.title, s.fill]}>{setup ? headings.create : kind === "plan" && task ? "Edit step" : headings[kind]}</Text>
      <Action label="Cancel" press={cancel} disabled={locked} />
    </View>
    <Text style={s.caption}>Host: {labels.get(scope.hostId)} · Goal book revision {revision}{goal && ` · ${goal.target}`}</Text>
    {task && <Text style={s.strong}>{task.title}</Text>}
    {goal && (kind === "check" || kind === "review") && <Text style={s.body}>Acceptance · {goal.acceptance}</Text>}
    {stale && <Text style={[s.body, s.note]}>{notice}</Text>}
    {setup && <>
      <Text style={s.body}>Save an outcome for this account on this host. Saving sends nothing.</Text>
      {field("Outcome", target, set("target"), false, "What should change?")}
      {field("Acceptance criteria", acceptance, set("acceptance"), true, "How will you know it worked?")}
      <Text style={s.strong}>Link a project session as leader (optional)</Text>
      {owner ? <>
        {canTrack && selected ? <>
          <Text style={s.body}>{selected.title} · {selected.project} · {selected.workspace}</Text>
          <Text style={s.caption}>Factory links the first step to this session and uses the outcome as its name.</Text>
        </> : <Text style={[s.body, s.note]}>Leader unavailable. Refresh hosts, choose again or remove the link.</Text>}
        <View style={[s.line, { flexWrap: "wrap" }]}>
          <Action label={picking ? "Close picker" : "Change leader"} press={togglePicker} disabled={locked} />
          <Action label="Remove leader" disabled={locked} press={() => {
            update({ owner: undefined, leaderKey: undefined, ownerQuery: "" });
            setPicking(false);
          }} />
        </View>
      </> : <>
        <Text style={s.caption}>Track the first step in an existing session. Linking doesn’t notify the agent.</Text>
        <Action icon="Link" label={picking ? "Close picker" : "Choose leader session"}
          press={togglePicker} disabled={locked} />
      </>}
      {picking && <Picker selection={canTrack ? owner : undefined} locked={locked} canUnlink={false}
        query={ownerQuery} setQuery={set("ownerQuery")} pick={(owner, leaderKey) => {
          update({ owner, leaderKey, ownerQuery: "" });
          setPicking(false);
        }} />}
      <Text style={s.caption}>To brief the agent, choose Insert goal in an empty prompt. On phones, tap the model first.
        {" "}Review before sending. Later changes aren’t sent automatically.</Text>
    </>}
    {kind === "track" && !setup && <>
      {canTrack && selected ? <Text style={s.strong}>Owner · {selected.title} · {selected.workspace}</Text> :
        <Text style={[s.body, s.note]}>Session unavailable. Refresh hosts or cancel and select it again.</Text>}
      <Text style={[s.body, s.note]}>The session title fills both fields. Edit private details before saving.
        {" "}The goal, first step and acceptance criteria are stored account-wide on this host. No message is sent.</Text>
      {field("Outcome", target, set("target"), false)}
      {field("First step", title, set("title"), false)}
      {field("Acceptance criteria", acceptance, set("acceptance"))}
    </>}
    {kind === "revise" && <>
      {field("Goal", target, set("target"), false)}
      {field("Acceptance criteria", acceptance, set("acceptance"))}
      {field("Reason for revision", reason, set("reason"))}
      {field("Evidence", evidence, set("evidence"))}
      <Text style={[s.caption, s.note]}>Revising reopens prior checks and reviews on this goal.</Text>
    </>}
    {kind === "plan" && goal && <>
      {draft.proposal && <Text style={[s.body, s.note]}>Untrusted reply suggestion. Review the title and optional prerequisite. Add a reason to confirm.</Text>}
      {field("Step name", title, set("title"), false)}
      {field("Reason for step", reason, set("reason"))}
      <Text style={s.strong}>Depends on · {dependsOn.length}/32</Text>
      <Text style={s.caption}>Select steps to require their acceptance. Cyclic choices are excluded.</Text>
      {choices.length > 8 && field("Find prerequisite", search, set("search"), false)}
      {choices.filter(item => item.title.toLowerCase().includes(search.trim().toLowerCase())).map(item => {
        const selected = dependsOn.includes(item.taskId);
        return <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: selected }}
          key={item.taskId} disabled={locked || (!selected && dependsOn.length >= 32)}
          onPress={() => update({ dependsOn: selected ? dependsOn.filter(id => id !== item.taskId) : [...dependsOn, item.taskId] })}
          style={({ pressed }) => [s.row, s.line, (pressed || selected) && s.active]}>
          <Icon name={selected ? "SquareCheck" : "Square"} size={18} color={selected ? c.accent : c.foregroundMuted} />
          <Text style={s.body}>{item.title}</Text>
        </Pressable>;
      })}
    </>}
    {kind === "assign" && <>
      <Text style={s.strong}>Current owner · {linked ? `${linked.title} · ${linked.workspace}` :
        current === null ? "No session linked" : "Session outside the current view"}</Text>
      <Picker selection={owner} pick={set("owner")} locked={locked} query={ownerQuery} setQuery={set("ownerQuery")}
        canUnlink={current !== null} />
      {!unchanged && owner !== undefined && <Text style={s.strong}>{owner === null ? "Remove link" :
        canLink ? `Link to ${selected?.title}` : "Session no longer available. Choose again."}</Text>}
    </>}
    {kind === "declare" && <>
      {options(["planned", "working", "blocked", "done"] as const, status, set("status"))}
      {status === "blocked" && field("Blocking question or reason", reason, set("reason"))}
      {status === "done" && field("Artifact reference (no spaces)", artifact, set("artifact"), false)}
    </>}
    {kind === "decide" && <>
      <Text selectable style={s.body}>{task?.reason}</Text>
      {field("Decision and reason", reason, set("reason"))}
      <Text style={s.caption}>Save decision records the answer without messaging the owner. The step returns to Planned. The owner’s status and pending approvals stay unchanged.</Text>
    </>}
    {(kind === "check" || kind === "review") && <>
      <Text selectable style={s.body}>Artifact · {artifact}</Text>
      {kind === "review" && <Text style={s.body}>Check · {task?.check?.evidence}</Text>}
      {kind === "check" ? options(["pass", "fail"] as const, check, set("check"))
        : options(["accept", "reject"] as const, review, set("review"))}
      {field("Evidence", evidence, set("evidence"))}
      <Text style={s.caption}>Recorded as an operator statement, not independent verification or delivery.</Text>
    </>}
    {task && <Text style={s.caption}>Changes can invalidate existing evidence and dependent steps.</Text>}
    {!stale && !!notice && <Text style={[s.body, s.note]}>{notice}</Text>}
    {hint && <Text style={s.caption}>{hint}</Text>}
    {attempted && !valid && <Text style={[s.body, s.note]}>Complete all fields and choose a valid option.</Text>}
    {uncertain ? <>
      <Text style={[s.body, s.note]}>Save unconfirmed. Refresh to check the original request before retrying.</Text>
      <Action label="Check save" press={refresh} disabled={saving} />
      <Action label="Retry same request" press={() => save(uncertain)} disabled={saving || stale ||
        (kind === "assign" && !canLink) || (kind === "track" && !canTrack)} />
      <Abandon abandon={abandon} />
    </> : <Action primary label={saving ? "Saving…" : draft.proposal ? "Confirm and add step" :
      kind === "assign" && current !== null && owner === null ? "Remove link" : submit[kind]}
      press={() => send()} disabled={locked || stale || ((!!draft.proposal || kind === "assign" || kind === "track") && !valid)} />}
    {recipient && <>
      <Text style={s.strong}>Owner · {recipient.title}</Text>
      <Text style={s.body}>{recipient.project} · {recipient.workspace} · {recipient.state}</Text>
      <Text style={s.caption}>Quote only this decision in the owner’s empty draft. Factory never sends it. Review all attachments and use Send in Paseo. Approvals are separate.</Text>
      <Action label="Save & prepare message" icon="MessageSquare" press={() => send(true)}
        disabled={locked || stale || !valid} />
    </>}
  </ScrollView>;
}

export function Abandon({ abandon }: { abandon(): void }) {
  const { s, snapshot } = useRoom();
  return <>
    <Text style={[s.body, s.note]}>Abandoning closes this form. The original save may still arrive.</Text>
    <Action label="Abandon save" press={abandon} disabled={snapshot.saving} />
  </>;
}

import { Icon } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { pendingStep } from "./book.ts";
import type { HostView } from "./directory.ts";
import { RoomContext, type RoomProps } from "./room-context.tsx";
import { failureEvidence, goalBrief, stateOf } from "./room.ts";
import { requestProvenance, sessionSignal, type Session, type sessionWatch } from "./sessions.ts";

export const AssignmentViews = createContext<ReadonlyMap<string, HostView> | null>(null);

export function AssignedStep({ row, parent, s }: { row: Session; parent?: Session; s: RoomProps["s"] }) {
  const room = useContext(RoomContext);
  const views = useContext(AssignmentViews);
  const step = pendingStep(room, views?.get(row.serverId), row);
  const provenance = requestProvenance(parent?.title, step?.goal.target);
  const source = provenance.parent && <Text style={s.body} numberOfLines={2}>{provenance.parent}</Text>;
  if (!step) return source ?? null;
  const { goal, task, held, prerequisite, extra } = step;
  const state = stateOf(task);
  const label = state === "Blocked" ? "Blocked step" : state === "Check failed" || state === "Review rejected"
    ? state : "Assigned step";
  return <>
    <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 6 }}>
      <Text style={s.caption} numberOfLines={2}>{provenance.goal}</Text>
      {!!held && <Text style={s.label}>{held} {held === 1 ? "step" : "steps"} held up</Text>}
      {!!extra && <Text style={s.caption}>+{extra} {extra === 1 ? "link" : "links"}</Text>}
    </View>
    <Text style={s.label} numberOfLines={2}>{label}{task.title !== goal.target && ` · ${task.title}`}</Text>
    {!!prerequisite && <Text style={s.caption} numberOfLines={2}>Prerequisite · {prerequisite}</Text>}
    {source}
  </>;
}

function GoalSignal() {
  const room = useContext(RoomContext);
  const brief = useMemo(() => room?.goals.length ? goalBrief(room.goals, room.rows, room.book.hostId) : undefined,
    [room?.goals, room?.rows, room?.book.hostId]);
  if (!room || !brief || !room.access.current() || room.snapshot.warning || room.snapshot.uncertain) return null;
  const { s, theme: { colors: c }, wide, go, labels, book } = room;
  const { focus, task, reason, affected, review, check, goal, counts, secondary, nextEvidence } = brief;
  const tone = task?.stale ? c.statusWarning : focus ? c.statusDanger : c.accent;
  const shown = wide ? 3 : 2;
  return <>
    <Pressable accessibilityRole="button" onPress={() => { if (room.access.current()) go(goal, task); }}
      style={({ pressed }) => [s.feature, { borderLeftColor: tone, padding: wide ? 12 : 8 }, pressed && s.active]}>
      <View style={s.line}>
        <Icon name={focus || task?.stale ? "CircleAlert" : "Target"} color={tone} size={16} />
        <Text style={[s.label, s.fill]}>{task ? stateOf(task) : "Goal"}
          {labels.size > 1 && ` · ${labels.get(book.hostId)}`}</Text>
        <Text style={s.label}>{counts.total ? `${counts.accepted}/${counts.total} accepted` : "No steps"}</Text>
      </View>
      {!!counts.total && wide && <View style={{ backgroundColor: c.border, height: 4, borderRadius: 2 }}>
        <View style={{ backgroundColor: c.statusSuccess, width: `${counts.accepted / counts.total * 100}%`, height: 4 }} />
      </View>}
      {task && task.title !== goal.target && <Text style={s.caption} numberOfLines={2}>{goal.target}</Text>}
      <Text style={wide ? [s.heading, { marginVertical: 0 }] : s.strong} numberOfLines={2}>{task?.title ?? goal.target}</Text>
      {task?.stale ? <Text style={s.body}>Recheck this step. Earlier evidence no longer applies.</Text>
        : reason ? <Text style={s.body} numberOfLines={wide ? 4 : 2}>{reason}</Text>
        : task && (task === review?.task || task === check?.task) &&
          <Text style={s.body} numberOfLines={2}>Artifact · {task.artifact}</Text>}
      {!!affected.length && <Text style={s.body} numberOfLines={wide ? 4 : 2}>
        <Text style={s.strong}>{task?.stale ? "Downstream" : "Holds up"} {affected.length} · </Text>
        {affected.slice(0, shown).map(step => step.title).join(", ")}
        {affected.length > shown && ` +${affected.length - shown} more`}
      </Text>}
      <View style={s.line}>
        <Text style={s.label}>{task ? "Inspect step" : "Inspect goal"}</Text>
        <Icon name="ChevronRight" size={15} color={c.accent} />
        {!!counts.total && <Text style={s.caption}>Delivery unverified</Text>}
      </View>
    </Pressable>
    {[secondary, nextEvidence].map(step => {
      if (!step) return null;
      const { goal, task } = step;
      const failure = failureEvidence(task);
      return <Pressable key={JSON.stringify([goal.goalId, task.taskId])} accessibilityRole="button"
        onPress={() => { if (room.access.current()) go(goal, task); }}
        style={({ pressed }) => [s.row, s.line, pressed && s.active]}>
        <Icon name={failure ? "CircleAlert" : "ClipboardCheck"} size={16} color={failure ? c.statusDanger : c.accent} />
        <View style={s.fill}>
          <Text style={s.label} numberOfLines={2}>{stateOf(task)} · {goal.target}</Text>
          <Text style={s.strong} numberOfLines={2}>{task.title}</Text>
          {failure ? <Text style={s.body} numberOfLines={wide ? 4 : 2}>{failure}</Text> :
            wide && <Text style={s.caption} numberOfLines={1}>Artifact · {task.artifact}</Text>}
        </View>
        <Icon name="ChevronRight" size={16} color={c.accent} />
      </Pressable>;
    })}
  </>;
}

type Props = Pick<RoomProps, "s" | "theme" | "labels" | "wide" | "choose"> & {
  watch: ReturnType<typeof sessionWatch>; requests: number; flagged: boolean; missing: boolean; scoped: boolean;
  show(filter: "Errors" | "Waiting"): void;
};

export function Operations({ s, theme: { colors: c }, labels, wide, choose, watch, requests, flagged, missing, scoped, show }: Props) {
  function group(filter: "Errors" | "Waiting", rows: Session[]) {
    if (!rows.length) return null;
    const failed = filter === "Errors";
    const count = wide ? (failed ? 5 : 3) : 1;
    return <>
      <Text style={wide ? s.heading : [s.label, { marginTop: 10 }]}>
        {failed ? "Errors to inspect" : "Other waiting sessions"}
      </Text>
      <Text style={s.caption}>{failed ? "Check what stopped before retrying."
        : "Check unexpected waits. Background work can be normal."}</Text>
      {rows.slice(0, count).map(row => <Pressable key={row.key} accessibilityRole="button"
        onPress={() => choose(row)} style={({ pressed }) => [s.line, s.row, pressed && s.active]}>
        <Icon name={failed ? "CircleAlert" : "Hourglass"} size={16} color={failed ? c.statusDanger : c.statusWarning} />
        <View style={s.fill}>
          <Text style={s.strong} numberOfLines={2}>{row.title}</Text>
          <Text style={s.body}>{sessionSignal(row)}</Text>
          <AssignedStep row={row} s={s} />
          <Text style={s.caption} numberOfLines={1}>
            {labels.size > 1 && `${labels.get(row.serverId)} · `}{row.project} · {row.workspace}
          </Text>
        </View>
        <Text style={s.label}>Inspect</Text>
        <Icon name="ChevronRight" size={15} color={c.accent} />
      </Pressable>)}
      {rows.length > count && <Pressable accessibilityRole="button" onPress={() => show(filter)}
        style={({ pressed }) => [s.button, pressed && s.active]}>
        <Text style={s.label}>{rows.length - count} more · Show all {filter.toLowerCase()}</Text>
      </Pressable>}
    </>;
  }
  return <>
    {wide && <Text accessibilityRole="header" style={s.heading}>{scoped ? "Workspace brief" : "Operations brief"}</Text>}
    {!scoped && <GoalSignal />}
    {group("Errors", watch.errors)}
    {group("Waiting", watch.waiting)}
    {wide && !watch.errors.length && !watch.waiting.length && <View style={{ gap: 6, marginTop: 12 }}>
      <Text style={s.strong}>{flagged ? "Check flagged sessions in the list" : "No waits or errors in view"}</Text>
      <Text style={s.body}>{requests ? "Open a pending request to answer or review it in chat."
        : missing ? "Check host coverage before ruling out pending requests."
        : scoped ? "No pending requests in this workspace view."
        : "No questions or permissions are pending on these pages."}</Text>
    </View>}
  </>;
}

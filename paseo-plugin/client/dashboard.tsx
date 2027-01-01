import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View, type ScrollView as NativeScroll } from "react-native";
import type { Goal, Task } from "../shared/goals.ts";
import { currentLinks } from "./book.ts";
import { Action, useRoom } from "./room-context.tsx";
import { bestMatch, failureEvidence, goalLead, independentFailure, overview, ownerOf, progress, railSteps, running,
  stateOf, type Step } from "./room.ts";
import { decisionContext, decisionMatches, dependencies, describe, matchesStep, replySource } from "./side.ts";
import { SideChat } from "./side-chat.tsx";
import { FinalReply, GoalBrief } from "./step-tools.tsx";
import { sourceTitle, turnTime } from "./sessions.ts";
import { AssignedStep, AssignmentViews } from "./operations.tsx";

function Line({ press, children, alert }: {
  press(): void; children: ReactNode; alert?: boolean;
}) {
  const { s, theme: { colors: c } } = useRoom();
  return <Pressable accessibilityRole="button" onPress={press}
    style={({ pressed }) => [s.row, s.line, { paddingVertical: 6, minHeight: 44, gap: 7 },
      alert && { borderLeftWidth: 3, borderLeftColor: c.statusDanger, backgroundColor: c.surface1 },
      pressed && s.active]}>
    {children}
    <Icon name="ChevronRight" color={c.foregroundMuted} size={15} />
  </Pressable>;
}

function More({ total, limit, expand }: { total: number; limit: number; expand(): void }) {
  if (total <= limit) return null;
  return <Action label={`Show more · ${total - limit} left`} press={expand} />;
}

function Meter({ goal }: { goal: Goal }) {
  const { s, wide, theme: { colors: c } } = useRoom();
  const { done, checked, accepted, total } = progress(goal);
  return <View style={{ width: wide ? 112 : 94, gap: 2 }}>
    <Text style={[s.label, { textAlign: "right" }]}>{total ? `${accepted}/${total} accepted` : "No steps"}</Text>
    {!!total && <View style={{ backgroundColor: c.border, height: 4, borderRadius: 2 }}>
      <View style={{ backgroundColor: c.statusSuccess, width: `${accepted / total * 100}%`, height: 4, borderRadius: 2 }} />
    </View>}
    {!!total && <Text style={[s.caption, { textAlign: "right" }]}>{done} reported{"\n"}{checked} checked</Text>}
  </View>;
}

function useOwner() {
  const { rows, access: { scope } } = useRoom();
  return (task: Task) => ownerOf(task.owner, scope.hostId, rows);
}

function StepRow({ step: { goal, task }, context, risk, decision }: {
  step: Step; context?: boolean; risk?: boolean; decision?: string;
}) {
  const { s, go, theme: { colors: c } } = useRoom();
  const owner = useOwner()(task);
  const issue = task.stale ? (task.status === "blocked" ? "Revisit decision" : "Reconfirm status")
    : failureEvidence(task) ?? task.reason ?? task.review?.evidence ?? task.check?.evidence;
  return <Line press={() => go(goal, task)} alert={risk && (task.stale || task.status === "blocked" ||
    task.review?.result === "reject" || task.check?.result === "fail")}>
    <Icon name={risk ? "CircleAlert" : "Circle"} size={14}
      color={risk ? c.statusWarning : running(owner) && stateOf(task) === "Working" ? c.statusSuccess : c.foregroundMuted} />
    <View style={s.fill}>
      <Text style={s.strong} numberOfLines={2}>{task.title}</Text>
      <Text style={s.caption} numberOfLines={2}>{stateOf(task)}{context && ` · ${goal.target}`} · {owner?.title ?? "No visible owner"}</Text>
      {risk && !!issue && <Text style={s.body} numberOfLines={2}>{issue}</Text>}
      {!!decision && <Text style={s.body}>{decision}</Text>}
    </View>
  </Line>;
}

type Summary = ReturnType<typeof overview>;
function Risks({ room, search }: { room: Summary; search: string }) {
  const { s, labels, choose, incomplete, wide, theme: { colors: c } } = useRoom();
  const [expanded, setExpanded] = useState(0);
  const limit = expanded || (wide ? 6 : 1);
  const { native } = room;
  const risks = railSteps(room, search);
  const riskLabel = room.focus && !search ? "Other risks" : "Risks";
  const riskLimit = wide || expanded || !native.length || (search && room.focus) ? limit : 0;
  if (!native.length && !risks.length && !incomplete && !wide) return null;
  return <>
    {!!native.length && <Text style={wide ? s.heading : s.label}>
      Pending requests · {native.length}
      {!riskLimit && !!risks.length && ` · ${riskLabel} · ${risks.length}`}
    </Text>}
    {!wide && incomplete && <Text style={s.caption}>Incomplete session coverage</Text>}
    {wide && incomplete && <Text style={[s.caption, s.note]}>Incomplete session coverage. Check Sessions for host details.</Text>}
    {native.slice(0, limit).map(item => <Line key={item.key} alert press={() => choose(item.row, undefined, item.key)}>
      <Icon name={item.request?.kind === "Question" ? "MessageCircleQuestion" : "ShieldAlert"}
        size={16} color={c.statusWarning} />
      <View style={s.fill}>
        <Text style={s.strong} numberOfLines={2}>{item.request?.kind}
          {item.row.requests > 1 && ` ${item.position}/${item.row.requests}`} · {item.parent ? item.row.title : sourceTitle(item)}</Text>
        <Text style={item.request?.label === "Review permission" ? s.caption : s.body} numberOfLines={2}>{item.request?.label}</Text>
        <AssignedStep row={item.row} parent={item.parent} s={s} />
        <Text style={s.caption} numberOfLines={wide ? 1 : 2}>{item.row.project} · {labels.get(item.row.serverId)}</Text>
      </View>
    </Line>)}
    {!!riskLimit && !!risks.length && <Text style={wide ? s.heading : s.label}>
      {riskLabel} · {risks.length}
    </Text>}
    {!!riskLimit && !!risks.length && <Text style={s.caption}>Blockers and evidence gaps</Text>}
    {risks.slice(0, riskLimit).map(step =>
      <StepRow key={JSON.stringify([step.goal.goalId, step.task.taskId])} step={step} risk context />)}
    <More total={risks.length + native.length} limit={Math.min(riskLimit, risks.length) + Math.min(limit, native.length)}
      expand={() => setExpanded(limit + 15)} />
    {!wide && !!expanded && <Action label="Show less" press={() => setExpanded(0)} />}
    {wide && <>
      <Text style={s.heading}>Delivery unverified</Text>
      <Text style={s.caption}>Counts reflect recorded steps. Operator checks and reviews are not independent verification.</Text>
    </>}
  </>;
}

// Draw a trunk and a branch for each destination. Intermediate nodes are
// the actual shortest route from the featured blocker, not inferred order.
function Branch({ step: { goal, task }, path, last }: { step: Step; path?: Task[]; last: boolean }) {
  const { s, theme: { colors: c }, go, wide } = useRoom();
  const owner = useOwner()(task);
  const color = path ? c.statusWarning : running(owner) ? c.statusSuccess : c.foregroundMuted;
  const via = path?.slice(1, -1).map(node => node.title).join(" → ");
  const duration = owner && turnTime(owner, Date.now());
  return <View style={{ flexDirection: "row" }}>
    <View style={{ width: 30, marginLeft: 9 }}>
      <View style={{ position: "absolute", top: 0, bottom: last ? "50%" : 0,
        borderLeftWidth: 2, borderColor: c.foregroundMuted }} />
      <View style={{ position: "absolute", top: "50%", width: 20, borderTopWidth: 2, borderColor: c.foregroundMuted }} />
      <View style={{ position: "absolute", top: "50%", left: 18, marginTop: -4, width: 10, height: 10,
        borderRadius: 5, borderColor: color, borderWidth: 2, backgroundColor: c.surface0 }} />
    </View>
    <View style={s.fill}>
      <Line press={() => go(goal, task)}>
        <View style={s.fill}>
          <Text style={s.strong} numberOfLines={2}>{task.title}</Text>
          <Text style={s.caption} numberOfLines={2}>{path ? (via ? `Via ${via}` : "Direct dependency") : goal.target}</Text>
        </View>
        <View style={s.fill}>
          <Text style={s.body} numberOfLines={1}>{owner?.title ?? "No visible owner"}</Text>
          <Text style={s.caption} numberOfLines={2}>Step: {stateOf(task)}{owner && ` · Owner: ${owner.state}`}{duration && ` · ${duration}`}</Text>
        </View>
        {wide && !path && <Meter goal={goal} />}
        {wide && path && <View style={{ width: 98, alignItems: "flex-end", gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            {path.slice(0, 7).map((node, i) => <View key={node.taskId} style={{ flexDirection: "row", alignItems: "center" }}>
              {i > 0 && <View style={{ width: 7, height: 1, backgroundColor: c.foregroundMuted }} />}
              <View style={{ width: 8, height: 8, borderRadius: 4, borderWidth: 1, borderColor: color,
                backgroundColor: i === 0 ? color : c.surface0 }} />
            </View>)}
          </View>
          <Text style={s.caption}>{path.length - 1} link{path.length === 2 ? "" : "s"}</Text>
        </View>}
      </Line>
    </View>
  </View>;
}

function Focus({ room: { focus, paths, moving, observed } }: { room: Summary }) {
  const room = useRoom();
  const { s, wide, go, edit, access, choose, snapshot, theme: { colors: c } } = room;
  const views = useContext(AssignmentViews);
  const [limit, setLimit] = useState(4);
  const [running, setRunning] = useState(3);
  const [recorded, setRecorded] = useState(3);
  const task = focus?.task;
  const decision = task?.status === "blocked";
  const question = task && !task.stale && (failureEvidence(task) ?? task.reason);
  const plan = focus?.goal.history.slice().reverse().find(({ change }) =>
    change.kind === "plan" && change.taskId === task.taskId)?.change;
  const resolveOwner = useOwner();
  const owner = task && resolveOwner(task);
  const confirmed = () => owner && currentLinks(room, views?.get(owner.serverId), owner)
    .some(link => link.goal === focus?.goal && link.task === task);
  const sibling = useMemo(() => focus && independentFailure(focus.goal, focus.task), [focus]);
  return <>
    {focus && <View style={[s.feature, { borderLeftColor: c.accent }, wide && s.line]}>
      <View style={[wide && s.fill, { gap: 4 }]}>
        <Text style={s.label} numberOfLines={2}>{task.stale ? "Stale blocker" : decision ? "Decision needed" : stateOf(task)} · {focus.goal.target}</Text>
        <Text style={s.title} numberOfLines={3}>{question || task.title}</Text>
        {plan?.kind === "plan" && <Text style={s.body} numberOfLines={2}>{plan.reason}</Text>}
        <Text style={s.label}>{paths.length} downstream {paths.length === 1 ? "step" : "steps"} affected</Text>
        {decision && access.writable && <Text style={s.caption}>
          Saving returns the step to Planned. It does not change the owner’s status. You can prepare a draft without sending or approving anything.
        </Text>}
      </View>
      {decision && access.writable
        ? <Action primary label="Record decision" press={() => edit("decide", focus.goal, task)} />
        : <Action primary label="Inspect step" press={() => go(focus.goal, task)} />}
    </View>}
    {focus && <>
      {sibling && !snapshot.warning && !snapshot.uncertain && <Line alert press={() => go(focus.goal, sibling)}>
        <Text style={[s.label, s.fill]}>Independent failure · {sibling.title}</Text>
      </Line>}
      <View style={s.line}>
        <View style={s.fill}>
          <Line press={() => go(focus.goal, task)}>
            <Icon name="GitBranch" color={c.statusWarning} size={19} />
            <View style={s.fill}>
              <Text style={s.strong} numberOfLines={2}>{task.title}</Text>
              <Text style={s.caption}>{owner ? `Owner · ${owner.title}` : "No visible owner"}</Text>
            </View>
          </Line>
        </View>
        {decision && !task.stale && owner && confirmed() && <Action label="Open chat" press={() => {
          if (confirmed()) choose(owner, { goalId: focus.goal.goalId, taskId: task.taskId });
        }} />}
      </View>
      {paths.slice(0, limit).map((path, i) => <Branch key={path.at(-1)!.taskId} path={path}
        step={{ goal: focus.goal, task: path.at(-1)! }} last={i === Math.min(limit, paths.length) - 1} />)}
      <More limit={limit} total={paths.length} expand={() => setLimit(limit + 16)} />
    </>}
    {!!observed.length && <>
      <View style={[s.line, { marginTop: 10, minHeight: 34 }]}>
        <Icon name="Activity" color={c.statusSuccess} size={19} />
        <Text style={[s.strong, s.fill]}>Moving independently · {observed.length} with running sessions</Text>
      </View>
      {observed.slice(0, running).map((step, i) => <Branch key={JSON.stringify([step.goal.goalId, step.task.taskId])}
        step={step} last={i === Math.min(running, observed.length) - 1} />)}
      <More limit={running} total={observed.length} expand={() => setRunning(running + 16)} />
    </>}
    {!!moving.length && <>
      <Text style={s.heading}>Recorded working · {moving.length} without a visible running session</Text>
      {moving.slice(0, recorded).map((step, i) => <Branch key={JSON.stringify([step.goal.goalId, step.task.taskId])}
        step={step} last={i === Math.min(recorded, moving.length) - 1} />)}
      <More limit={recorded} total={moving.length} expand={() => setRecorded(recorded + 16)} />
    </>}
  </>;
}

function GoalLine({ goal }: { goal: Goal }) {
  const { s, go, wide, theme: { colors: c } } = useRoom();
  const owner = useOwner();
  const next = goalLead(goal);
  return <View style={[s.row, s.line]}>
    <View style={[s.fill, wide && [s.line, { flex: 2 }]]}>
      <Pressable accessibilityRole="button" onPress={() => go(goal)}
        style={({ pressed }) => [s.button, wide && s.fill, { alignItems: "flex-start" }, pressed && s.active]}>
        <Text style={s.strong} numberOfLines={2}>{goal.target}</Text>
      </Pressable>
      {next ? <Pressable accessibilityRole="button" onPress={() => go(goal, next)}
        style={({ pressed }) => [s.button, wide && s.fill, { alignItems: "flex-start" }, pressed && s.active]}>
        <Text style={s.body} numberOfLines={2}>{next.title}</Text>
        {!wide && <Text style={s.caption}>{stateOf(next)}</Text>}
      </Pressable> : <Text style={[s.caption, wide && s.fill]}>{goal.tasks.length ? "Delivery unverified" : "Plan steps"}</Text>}
    </View>
    {wide && <>
      <Text style={[s.caption, s.fill]} numberOfLines={2}>{next ? owner(next)?.title ?? "No visible owner" : "—"}</Text>
      <Text style={[s.label, { width: 90 }]}>{next ? stateOf(next) : "—"}</Text>
    </>}
    <Pressable accessibilityRole="button" accessibilityLabel={`View goal: ${goal.target}`} onPress={() => go(goal)}
      style={({ pressed }) => [s.line, pressed && s.active]}>
      <Meter goal={goal} />
      <Icon name="ChevronRight" color={c.foregroundMuted} size={15} />
    </Pressable>
  </View>;
}

export function Dashboard({ query, setQuery, hidden }: { query: string; setQuery(value: string): void; hidden: boolean }) {
  const { s, wide, goals, rows, access, edit, go, theme: { colors: c } } = useRoom();
  const scroll = useRef<NativeScroll>(null);
  const offset = useRef(0);
  useLayoutEffect(() => {
    if (!hidden) scroll.current?.scrollTo({ y: offset.current, animated: false });
  }, [hidden]);
  const room = useMemo(() => overview(goals, rows, access.scope.hostId), [goals, rows, access.scope.hostId]);
  const [limit, setLimit] = useState(30);
  const search = query.trim().toLowerCase();
  const owner = useOwner();
  const decisions = useMemo(() => decisionMatches(goals, search), [goals, search]);
  const hits = search ? room.steps.filter(({ goal, task }) => matchesStep(goal, task, search, decisions) ||
    [goal.target, stateOf(task), owner(task)?.title].some(text => text?.toLowerCase().includes(search))) : [];
  const filtered = search ? goals.filter(goal => `${goal.target} ${goal.acceptance}`.toLowerCase().includes(search)) : goals;
  const rail = <Risks room={room} search={search} />;
  return <View style={[s.fill, wide && { flexDirection: "row" }, hidden && { display: "none" }]}>
    <View style={s.fill}>
      <ScrollView ref={scroll} scrollEventThrottle={16}
        onScroll={event => { if (!hidden) offset.current = event.nativeEvent.contentOffset.y; }}
        contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        {!hidden && <SideChat s={s} toolbar={<>
          {wide && <Text style={[s.strong, s.fill]}>{goals.length} {goals.length === 1 ? "goal" : "goals"} · {room.steps.length} {room.steps.length === 1 ? "step" : "steps"}</Text>}
          <TextInput style={[s.search, { minWidth: 0 }, wide ? { maxWidth: 340 } : { flexBasis: 148 }]} accessibilityLabel="Find goals or steps"
            placeholder={wide ? "Goals, steps, decisions or owners" : "Work or decisions"} placeholderTextColor={c.foregroundMuted} value={query}
            autoCorrect={false} onChangeText={value => { setQuery(value); setLimit(30); }}
            onSubmitEditing={() => {
              const match = bestMatch(search, filtered, hits);
              if (match) go(match.goal, match.task);
            }} />
          {!!query && <Action label="Clear" press={() => setQuery("")} />}
        </>} />}
        {!wide && rail}
        {!search && <Focus room={room} />}
        {!goals.length && <View style={[s.feature, { borderLeftColor: c.accent }]}>
          <Text style={s.title}>No goals on this host</Text>
          <Text style={s.body}>Describe the outcome and how you’ll check success. Save it for this account on this host, with or without a leader session.</Text>
          <Text style={s.caption}>Saving sends nothing. Use Insert goal in a chat or new agent draft to review a snapshot before sending.</Text>
          {access.writable && <Action primary label="Create first goal" press={() => edit("create")} />}
        </View>}
        {!!goals.length && <>
          <Text style={s.heading}>{search ? `Matching goals · ${filtered.length}` : "All goals"}</Text>
          {wide && !!filtered.length && <View style={[s.line, { padding: 6, backgroundColor: c.surface1 }]}>
            {["Goal", "Current step", "Owner session"].map(title => <Text key={title} style={[s.label, s.fill]}>{title}</Text>)}
            <Text style={[s.label, { width: 90 }]}>State</Text>
            <Text style={[s.label, { width: 122, textAlign: "center" }]}>Steps</Text>
          </View>}
          {filtered.map(goal => <GoalLine key={goal.goalId} goal={goal} />)}
          {!!search && <>
            <Text style={s.heading}>Matching steps · {hits.length}</Text>
            {hits.slice(0, limit).map(step => <StepRow key={JSON.stringify([step.goal.goalId, step.task.taskId])}
              step={step} context decision={decisions.get(step.task)} />)}
            <More limit={limit} total={hits.length} expand={() => setLimit(limit + 30)} />
          </>}
        </>}
        {!wide && <Text style={[s.caption, { marginTop: 12 }]}>Delivery unverified. Operator records are not independent checks.</Text>}
      </ScrollView>
    </View>
    {wide && <ScrollView style={[s.side, { flexGrow: 0, flexShrink: 0 }]} contentContainerStyle={s.content}>{rail}</ScrollView>}
  </View>;
}

export function Detail({ goal, task }: { goal: Goal; task?: Task }) {
  const { s, go, edit, choose, access, book, rows, snapshot, theme: { colors: c } } = useRoom();
  const [history, setHistory] = useState(0);
  const session = useOwner();
  const owner = task ? session(task) : goal.tasks.length === 1 ? session(goal.tasks[0]) : undefined;
  const source = task && replySource(book, goal, task, rows);
  const decisions = useMemo(() => task && decisionContext(goal, task), [goal, task]);
  const sibling = useMemo(() => task && independentFailure(goal, task), [goal, task]);
  const events = goal.history.filter(({ change }) => !task || ("taskId" in change && change.taskId === task.taskId)).reverse();
  const eligible = task && task.status === "done" && !task.stale && !task.waitingOn.length;
  const actions = [s.line, { flexWrap: "wrap" as const, marginVertical: 6 }];
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={[s.content, { width: "100%", maxWidth: 920, alignSelf: "center" }]}>
    <View style={[s.line, { flexWrap: "wrap" }]}>
      <Action icon="ArrowLeft" label={task ? "Back to goal" : "All goals"} press={() => go(task ? goal : undefined)} />
      {task && <Action label="All goals" press={() => go()} />}
      <View style={s.fill} />
      <Meter goal={goal} />
    </View>
    {task && <Text style={s.caption}>{task.title !== goal.target && `${goal.target} · `}{stateOf(task)}{task.stale && ` · Last status: ${task.status}`}</Text>}
    <Text selectable style={s.title}>{task?.title ?? goal.target}</Text>
    <Text selectable style={s.body}>Acceptance · {goal.acceptance}</Text>
    {owner && !snapshot.warning && <Line press={() => choose(owner)}>
      <View style={s.fill}>
        <Text style={s.strong}>{owner.title} · {owner.state}</Text>
        <Text style={s.caption}>{owner.project} · {owner.workspace}</Text>
      </View>
      <Text style={s.label}>Open chat</Text>
    </Line>}
    {(!task || !!owner) && <Text style={s.caption}>Choose Insert goal in an empty chat prompt or new agent draft.
      {" "}Review before sending. The snapshot doesn’t sync or link a session.</Text>}
    <SideChat s={s} goal={goal} task={task} />
    <GoalBrief key={JSON.stringify([goal.goalId, task?.taskId])} goal={goal} task={task} />
    {task ? <>
      {task.stale && <Text style={[s.strong, s.note]}>Stale · {task.status === "blocked" ? "Revisit decision" : "Reconfirm status"}. Earlier evidence no longer applies.</Text>}
      {!!task.reason && <Text selectable style={s.heading}>{task.stale && "Previous reason · "}{task.reason}</Text>}
      {!!decisions && <Text selectable style={s.body}>{decisions}</Text>}
      {!!task.artifact && <Text selectable style={s.body}>Artifact · {task.artifact}</Text>}
      {access.writable && task.status === "blocked" && <Text style={s.caption}>
        Saving returns this step to Planned. The owner’s status stays separate. You can prepare a draft for a confirmed owner without sending or approving anything.
      </Text>}
      {access.writable && <View style={actions}>
        {task.status === "blocked"
          ? <Action primary label="Record decision" press={() => edit("decide", goal, task)} />
          : <Action primary={!eligible} label="Record status" press={() => edit("declare", goal, task)} />}
        <Action label="Edit step" press={() => edit("plan", goal, task)} />
        <Action label="Link session" press={() => edit("assign", goal, task)} />
      </View>}
      {sibling && !snapshot.warning && !snapshot.uncertain && <>
        <Text style={s.label}>Independent failure · not resolved by this decision</Text>
        <StepRow step={{ goal, task: sibling }} risk />
      </>}
      {!owner && <Text style={s.caption}>No visible link. The session may be outside the active page.</Text>}
      {source && owner && !snapshot.warning && <FinalReply key={source} source={source} goal={goal} task={task} row={owner} />}
      <Text style={s.heading}>Operator evidence</Text>
      <Text style={s.caption}>Not independent verification. Delivery unverified.</Text>
      {[task.check, task.review].map(entry => entry && <Text key={entry.kind} selectable style={s.body}>
        Operator {entry.kind} · {entry.result} · {entry.artifact} · {entry.evidence}
      </Text>)}
      {eligible && access.writable ? <View style={actions}>
        <Action primary={task.check?.result !== "pass"} label="Record check" press={() => edit("check", goal, task)} />
        {task.check?.result === "pass" &&
          <Action primary={!task.review} label="Record review" press={() => edit("review", goal, task)} />}
      </View> : !eligible && <Text style={s.caption}>Checks require a current done artifact and accepted dependencies.</Text>}
      {!!task.dependsOn.length && <Text style={s.heading}>Depends on · {task.waitingOn.length} waiting</Text>}
      {dependencies(goal, task).map(item =>
        <StepRow key={item.taskId} step={{ goal, task: item }} />)}
      <Text style={s.heading}>Direct dependents</Text>
      {goal.tasks.some(item => item.dependsOn.includes(task.taskId)) ? goal.tasks
        .filter(item => item.dependsOn.includes(task.taskId)).map(item =>
          <StepRow key={item.taskId} step={{ goal, task: item }} />) : <Text style={s.caption}>None</Text>}
    </> : <>
      {access.writable && <View style={actions}>
        <Action primary label="Add step" icon="Plus" press={() => edit("plan", goal)} />
        <Action label="Revise goal" press={() => edit("revise", goal)} />
      </View>}
      <Text style={s.heading}>Steps · {goal.tasks.length}</Text>
      {goal.tasks.map(item => <StepRow key={item.taskId} step={{ goal, task: item }} />)}
      <Text style={[s.caption, { marginVertical: 10 }]}>Delivery unverified. Counts exclude stale, failed and waiting steps.</Text>
    </>}
    <Action icon="History" label={history ? "Hide history" : `History · ${events.length}`}
      press={() => setHistory(history ? 0 : 20)} />
    {events.slice(0, history).map(({ change, requestId, at }) => <View key={requestId} style={s.fields}>
      <Text style={[s.label, { color: c.foregroundMuted }]}>{new Date(at).toLocaleString()} · {change.kind}
        {"taskId" in change && ` · ${goal.tasks.find(item => item.taskId === change.taskId)?.title}`}</Text>
      <Text selectable style={s.body}>{describe(change, goal)}</Text>
    </View>)}
    {!!history && <More total={events.length} limit={history} expand={() => setHistory(history + 20)} />}
  </ScrollView>;
}

import type { PluginTheme } from "@getpaseo/plugin";
import {
  getPaseoClient, useComposers, useHosts, type PluginHostSummary, type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { AgentChat, FlatList, Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View, type FlatList as NativeList } from "react-native";
import { checkedChat, observeHost, selectedSession, unavailable, type HostView, type Reply, type SessionChoice } from "./directory.ts";
import { collapseHost, compactPreview, elsewhereSummary, filters, inWorkspace, limit, openSummary, pendingElsewhere, pickedRequest, requestFollowUp,
  requestSections, requestStatus, requestWorkspaces, reviewFinish, reviewStart, runningOverlap, sessionLines, sessionSignal, sessionWatch,
  sourceTitle, triage, turnTime, visibleRoots, workspaceReview,
  type Filter, type Session, type SessionLine, type TriageItem, type WorkspaceScope } from "./sessions.ts";
import { currentLinks, pendingStep, roomAccess, rushRequest, savedDecisionOwner } from "./book.ts";
import type { FactoryLifetime } from "./lifetime.ts";
import type { embeddedChats } from "./leader.ts";
import { ControlRoom } from "./control.tsx";
import { canAssign } from "./room.ts";
import { Action, RoomContext, type Preparation, type StepOrigin } from "./room-context.tsx";
import { SideChat } from "./side-chat.tsx";
import { handoffDecision } from "./side.ts";
import { AssignedStep, AssignmentViews, Operations } from "./operations.tsx";
import { selectedQuestion, type Picked, type Question } from "./questions.ts";

type FactoryProps = PluginScreenProps & { lifetime: FactoryLifetime; chats: ReturnType<typeof embeddedChats> };
type Props = FactoryProps & { hosts: readonly PluginHostSummary[] };
export type Styles = ReturnType<typeof styles>;
type Choice = SessionChoice & { fromStep?: StepOrigin; itemKey?: string; retired?: boolean;
  picked?: Picked; preview?: ReturnType<typeof compactPreview>; preparation?: Preparation };

function time(value?: number | string) {
  const date = new Date(value ?? NaN);
  if (!Number.isFinite(date.getTime())) return "Time unknown";
  const iso = date.toISOString();
  const day = iso.slice(0, 10);
  return (day === new Date().toISOString().slice(0, 10) ? "" : day + " ") + iso.slice(11, 19) + " UTC";
}

function styles({ colors: c, fontSize }: PluginTheme) {
  const body = Math.max(14, fontSize?.base ?? 14);
  const small = Math.max(12, body - 2);
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: c.surface0 },
    fill: { flex: 1, minWidth: 0, minHeight: 0 },
    line: { flexDirection: "row", alignItems: "center", gap: 8 },
    top: { paddingHorizontal: 14, paddingVertical: 5, borderBottomWidth: 1, borderColor: c.border },
    toolbar: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", padding: 8, gap: 4 },
    search: { minHeight: 44, flexGrow: 1, flexShrink: 1, flexBasis: 230, backgroundColor: c.surface1,
      color: c.foreground, fontSize: body, paddingHorizontal: 12, borderWidth: 1, borderColor: c.border, borderRadius: 8 },
    button: { minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "center",
      paddingHorizontal: 8, paddingVertical: 6, borderRadius: 7 },
    active: { backgroundColor: c.surface2 },
    primary: { backgroundColor: c.accent },
    primaryText: { color: c.accentForeground, fontSize: body, fontWeight: "600", flexShrink: 1 },
    pressed: { opacity: 0.65 },
    content: { paddingHorizontal: 14, paddingBottom: 42, gap: 2 },
    side: { width: "34%", borderLeftColor: c.border, borderLeftWidth: 1 },
    heading: { color: c.foreground, fontSize: body + 2, fontWeight: "700", marginTop: 14, marginBottom: 6 },
    title: { color: c.foreground, fontSize: body + 6, fontWeight: "700", flexShrink: 1 },
    strong: { color: c.foreground, fontSize: body, fontWeight: "600", flexShrink: 1 },
    body: { color: c.foreground, fontSize: body, flexShrink: 1 },
    caption: { color: c.foregroundMuted, fontSize: small, flexShrink: 1 },
    label: { color: c.foreground, fontSize: small, fontWeight: "600", flexShrink: 1 },
    row: { minHeight: 48, paddingVertical: 8, paddingHorizontal: 5, gap: 3,
      borderBottomWidth: 1, borderBottomColor: c.border },
    feature: { marginTop: 6, gap: 6, padding: 12, backgroundColor: c.surface1,
      borderLeftWidth: 3, borderTopRightRadius: 10, borderBottomRightRadius: 10 },
    note: { paddingVertical: 8, paddingHorizontal: 10, borderLeftWidth: 3,
      borderLeftColor: c.statusWarning, backgroundColor: c.surface1 },
    fields: { gap: 6, paddingVertical: 10, borderTopColor: c.border, borderTopWidth: 1, marginTop: 12 },
  });
}

function badge(state: string, theme: PluginTheme) {
  const c = theme.colors;
  switch (state) {
    case "Error": return { name: "CircleAlert", color: c.statusDanger };
    case "Question": return { name: "MessageCircleQuestion", color: c.accent };
    case "Permission": return { name: "ShieldAlert", color: c.statusWarning };
    case "Waiting": return { name: "Hourglass", color: c.statusWarning };
    case "Running": return { name: "Activity", color: c.statusSuccess };
    default: return { name: "Circle", color: c.foregroundMuted };
  }
}

function useDirectory(hosts: Props["hosts"], reset: (serverId: string, revoked: boolean) => void) {
  const [results, setResults] = useState(new Map<string, HostView>());
  const watchers = useRef(new Map<string, ReturnType<typeof observeHost>>());
  const viewers = useRef(new Map<string, string>());
  const refresh = () => watchers.current.forEach(w => w.refresh());
  useLayoutEffect(() => {
    const online = new Set(hosts.filter(h => h.status === "online").map(h => h.serverId));
    for (const [id, watcher] of watchers.current) {
      if (online.has(id)) continue;
      watcher.stop();
      watchers.current.delete(id);
      setResults(previous => {
        const next = new Map(previous);
        next.delete(id);
        return next;
      });
      reset(id, false);
    }
    for (const serverId of online) {
      if (watchers.current.has(serverId)) continue;
      watchers.current.set(serverId, observeHost(serverId, getPaseoClient, result => {
        // A reconnect may skip the explicit revocation event. Don't carry a
        // private search into a different account or grant set.
        const previous = viewers.current.get(serverId);
        if (!result.scope) reset(serverId, !!result.revoked);
        if (result.viewer) {
          if (previous && previous !== result.viewer) reset(serverId, true);
          viewers.current.set(serverId, result.viewer);
        }
        setResults(previous => new Map(previous).set(serverId, result));
      }));
    }
  }, [hosts]);
  useLayoutEffect(() => {
    const timer = setInterval(refresh, 15000);
    return () => {
      clearInterval(timer);
      watchers.current.forEach(w => w.stop());
      watchers.current.clear();
    };
  }, []);
  const views = new Map<string, HostView>();
  for (const host of hosts) {
    const result = results.get(host.serverId);
    const view = host.status !== "online" ? unavailable(host.status)
      : !result ? unavailable("Connecting…")
      : result.sampled && !result.current() ? unavailable("Connection changed") : result;
    views.set(host.serverId, view);
  }
  return { views, refresh };
}

function QueueContext({ views, pending, guide, narrow, s, labels, start }: {
  views: Map<string, HostView>; pending: TriageItem[]; guide: ReturnType<typeof requestSections>;
  narrow: boolean; s: Styles; labels: Map<string, string>; start(item: TriageItem, scope?: WorkspaceScope): void;
}) {
  const room = useContext(RoomContext);
  const linked = ({ row }: TriageItem) => !!pendingStep(room, views.get(row.serverId), row);
  const note = !room || !pending.some(linked)
    ? <Text style={s.caption}>Impact unknown · No confirmed step links. Check chat.</Text>
    : !pending.every(linked) && <Text style={s.caption}>Some requests have no confirmed step link.</Text>;
  const hit = rushRequest(room, views, pending);
  const item = reviewStart(pending, guide, hit?.item);
  if (!item) return note;
  const group = !hit && guide?.suggested?.group;
  const { row, request, parent, position } = item;
  return <View style={{ paddingBottom: 6, gap: 4 }}>
    <Pressable accessibilityRole="button" onPress={() => {
      if (!hit || room?.access.current()) start(item, group || undefined);
    }} style={({ pressed }) => [!narrow && s.line, { gap: 6 }, pressed && s.active]}>
      <View style={[s.button, s.primary]}><Text style={s.primaryText}>Start review</Text></View>
      <View style={!narrow && s.fill}>
        {group && <Text style={s.strong}>Most requests · {group.label} · {group.count}</Text>}
        <Text style={group ? s.label : s.strong}>{hit ? "Blocked step owner" : group ? "Owner" : "First in list order"}: {parent ? row.title : sourceTitle(item)}</Text>
        <Text style={s.caption}>{request?.label}{row.requests > 1 && ` ${position}/${row.requests}`} · {row.project}
          {group ? " · Review one at a time" : ` · ${row.workspace}${labels.size > 1 ? ` · Host: ${labels.get(row.serverId)}` : ""}`}</Text>
        {hit ? <AssignedStep row={row} parent={parent} s={s} /> : parent && <Text style={s.caption}>For {parent.title}</Text>}
      </View>
      <Text style={s.label}>{pending.length} pending · Or choose any row</Text>
    </Pressable>
    {note}
  </View>;
}

function WorkspaceReview({ label, items, start, s }: {
  label: string; items: TriageItem[]; start(item: TriageItem): void; s: Styles;
}) {
  const room = useContext(RoomContext);
  const views = useContext(AssignmentViews);
  return <Pressable accessibilityRole="button" accessibilityLabel={`Review ${items.length} in ${label}`}
    onPress={() => start(workspaceReview(items, row => pendingStep(room, views?.get(row.serverId), row)))}
    style={({ pressed }) => [s.button, s.active, pressed && s.pressed]}>
    <Text style={s.label}>Review {items.length}</Text>
  </Pressable>;
}

type DetailProps = {
  row: Session; view: HostView; label: string; s: Styles; navigation: Props["navigation"]; compact: boolean;
  choose: (row: Session) => void; close: () => void; fromStep?: StepOrigin; chats: Props["chats"];
  follow: ReturnType<typeof requestFollowUp>; nextHost?: string; advance(): void; scope: string;
  finish: ReturnType<typeof reviewFinish>; showAll(): void;
  picked: Picked; preview?: ReturnType<typeof compactPreview>; preparation?: Preparation;
};

type Inline = { question: Question; reply: Reply; selected?: string; busy?: "checking" | "waiting" };
type Reading = "loading" | "changed" | "unavailable" | "fallback" | Awaited<ReturnType<Reply>> | "cleared" | "another" | Question[] | Inline;
const unverified = "Request cleared. Answer not verified.";

function OptionReader({ reading, back, s, title, location, step, select, send }: {
  reading?: Reading; back(): void; s: Styles; title: string; location: string; step?: ReturnType<typeof pendingStep>;
  select(choice: Inline, label: string): void; send(choice: Inline): void;
}) {
  const choice = typeof reading === "object" && !Array.isArray(reading) ? reading : undefined;
  const disabled = !choice?.selected || !!choice.busy;
  // Keep the host modal mounted so it handles Escape and releases the scroll lock on close.
  return <Modal title={title} open={!!reading} onOpenChange={open => { if (!open) back(); }}>
    <Modal.Content scrollable={false} contentContainerStyle={{ padding: 8, gap: 6 }}>
      <ScrollView style={s.fill} contentContainerStyle={{ gap: 4 }}>
        {!reading ? null : typeof reading === "string" ? <Text style={s.body} accessibilityLiveRegion="polite">
          {reading === "loading" ? "Checking the pending question…"
            : reading === "checking" ? "Checking the result…"
            : reading === "another" ? "This question closed. Check chat for the next request."
            : reading === "cleared" ? unverified
            : reading === "unconfirmed" ? "Answer not verified. Check the live chat before answering again."
            : reading === "unsent" ? "Reply not sent. Check the live question in chat."
            : reading === "fallback" ? "Could not verify this session. Close to see other ways to open it."
            : reading === "changed" ? "This question changed or closed. Check the live chat."
            : "Options unavailable. Close to check the live question in chat."}
        </Text> : !Array.isArray(reading) ? <>
          <Text style={s.caption}>{location}</Text>
          {/* Reserve two lines so a lost link doesn't move the choices under a tap. */}
          <View style={{ minHeight: 2 * (s.label.fontSize + 3) }}>
            {step ? <>
              <Text style={[s.label, { lineHeight: s.label.fontSize + 3 }]} numberOfLines={step.held || step.extra ? 1 : 2}>
                Assigned step · {step.task.title}{step.task.title !== step.goal.target && ` · Goal: ${step.goal.target}`}
              </Text>
              {!!(step.held || step.extra) && <Text style={[s.label, { lineHeight: s.label.fontSize + 3 }]}>
                {[
                  step.held && `${step.held} ${step.held === 1 ? "step" : "steps"} held up`,
                  step.extra && `+${step.extra} ${step.extra === 1 ? "link" : "links"}`,
                ].filter(Boolean).join(" · ")}
              </Text>}
            </> : <Text style={s.caption}>No confirmed step link.</Text>}
          </View>
          <Text accessibilityRole="header" style={s.title}>{reading.question.question}</Text>
          <View accessibilityRole="radiogroup" accessibilityLabel={reading.question.header} style={{ gap: 6 }}>
            {reading.question.options.map(({ label, description }) => {
              const checked = reading.selected === label;
              return <Pressable key={label} accessibilityRole="radio" accessibilityLabel={`${label}. ${description}`}
                accessibilityState={{ checked, disabled: !!reading.busy }} disabled={!!reading.busy}
                onPress={() => select(reading, label)}
                style={({ pressed }) => [s.line, { alignItems: "flex-start", minHeight: 48, padding: 8, borderWidth: 1,
                  borderColor: checked ? s.primary.backgroundColor : s.row.borderBottomColor, borderRadius: 10 },
                  (pressed || checked) && s.active]}>
                <View style={{ width: 18, height: 18, borderRadius: 9, borderWidth: 1, alignItems: "center",
                  justifyContent: "center", borderColor: checked ? s.primary.backgroundColor : s.caption.color }}>
                  {checked && <View style={[s.primary, { borderRadius: 9, padding: 2 }]}>
                    <Icon name="Check" size={14} color={s.primaryText.color} />
                  </View>}
                </View>
                <View style={{ flex: 1, gap: 3 }}>
                  <Text style={s.strong}>{label}</Text>
                  <Text style={s.body}>{description}</Text>
                </View>
              </Pressable>;
            })}
          </View>
        </> : <>
          <Text style={s.caption}>Read-only snapshot · Check live question in chat</Text>
          {reading.map((q, index) => <View key={index} style={[s.fields, { gap: 4, paddingBottom: 0 },
            index === 0 && { paddingTop: 0, marginTop: 0, borderTopWidth: 0 }]}>
            <Text style={s.label}>{`Question ${index + 1} of ${reading.length}`}{q.header && ` · ${q.header}`}</Text>
            <Text accessibilityRole="header" style={[s.heading, { marginTop: 0, marginBottom: 0 }]}>{q.question}</Text>
            <Text style={s.caption}>{!q.options.length ? "Freeform answer" : [
              `${q.options.length} ${q.options.length === 1 ? "option" : "options"}`,
              q.multiSelect ? "Multiple choices allowed" : "Single choice",
              q.freeform ? "Freeform available" : "No freeform answer",
            ].join(" · ")}</Text>
            {q.options.map((option, i) => <View key={i} style={[s.active, { padding: 8, borderRadius: 8, gap: 4 }]}>
              <Text style={s.strong}>{option.label}</Text>
              {!!option.description && <Text style={s.body}>{option.description}</Text>}
              {!!option.preview && <Text style={s.body}>{option.preview}</Text>}
            </View>)}
          </View>)}
        </>}
      </ScrollView>
      <View style={choice && [s.line, { gap: 4 }]}>
        {choice && <Pressable accessibilityRole="button" disabled={disabled}
          accessibilityState={{ busy: !!choice.busy, disabled }} onPress={() => send(choice)}
          style={({ pressed }) => [s.button, s.primary, { flex: 1, paddingHorizontal: 4 }, (disabled || pressed) && s.pressed]}>
          <Text style={[s.primaryText, { textAlign: "center" }]}>{choice.busy === "checking" ? "Checking question…"
            : choice.busy === "waiting" ? "Waiting for Paseo…" : choice.selected
            ? `Reply: ${choice.selected}` : "Choose an answer"}</Text>
        </Pressable>}
        <Pressable accessibilityRole="button" onPress={back}
          style={({ pressed }) => [s.button, choice ? { maxWidth: "42%", paddingHorizontal: 4 } : s.primary, pressed && s.pressed]}>
          <Text style={[choice ? s.strong : s.primaryText, { textAlign: "center" }]}>
            {choice?.busy ? "Back to chat" : choice || Array.isArray(reading)
              ? "Answer in chat" : reading === "fallback" ? "Close" : "Back to chat"}
          </Text>
        </Pressable>
      </View>
    </Modal.Content>
  </Modal>;
}

function Detail({ row, view, label, s, navigation, choose, close, fromStep, compact, chats,
  follow, nextHost, advance, scope, finish, showAll, picked, preview, preparation }: DetailProps) {
  const room = useContext(RoomContext);
  const goal = fromStep && room?.goals.find(item => item.goalId === fromStep.goalId);
  const task = goal?.tasks.find(item => item.taskId === fromStep?.taskId);
  const visible = room && room.access === view.goals && room.access.current() ? room : undefined;
  const track = visible && canAssign(row, visible.book.hostId) ? visible.track : undefined;
  const assignments = currentLinks(room, view, row);
  const decision = handoffDecision(assignments, fromStep);
  const [context, setContext] = useState(false);
  const [chat, setChat] = useState<Awaited<ReturnType<typeof checkedChat>> | null>(null);
  const fallback = typeof AgentChat !== "function" ? "This version of Paseo does not support embedded chat."
    : chat === undefined ? "Could not verify this session. Recheck access in Paseo." : undefined;
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(true);
  // Detail is keyed by observation and immutable session identity, not each directory poll.
  useLayoutEffect(() => {
    let active = true;
    let unmountChat: (() => void) | undefined;
    mounted.current = true;
    if (context) setChat(null);
    else if (!fallback) void checkedChat(row.serverId, view, row).then(target => {
      if (!active) return;
      // Register before the toolbar or the isolated phone sheet first renders.
      if (target) unmountChat = chats.mount(target, view.current, preparation?.ticket);
      setChat(target);
    });
    return () => { active = false; mounted.current = false; unmountChat?.(); };
  }, [context]);
  const [feedback, setFeedback] = useState<string>();
  const handles = useComposers({ agentId: preparation && !feedback ? row.id : "" });
  useLayoutEffect(() => {
    setFeedback(undefined);
    return () => preparation?.ticket.cancel();
  }, [preparation]);
  useLayoutEffect(() => {
    if (!preparation || feedback) return;
    const { ticket, request: { change } } = preparation;
    // Returning from Goals remounts this view, not the native draft.
    // A consumed ticket says nothing about the draft's current contents.
    if (ticket.attempted) {
      setFeedback("Check the draft and attachments before using Send. Approvals are separate.");
      return;
    }
    if (context || fallback || !ticket.current() || change.kind !== "decide" || decision !== change.reason ||
        savedDecisionOwner(room, view, preparation) !== row) {
      ticket.cancel();
      setFeedback("Message not prepared. Check the owner and copy the decision manually.");
      return;
    }
    if (chat === null) return; // Only the original checkedChat may complete this selection.
    const result = chat && ticket.insert(chat, handles, decision);
    setFeedback(result === "occupied" ? "Draft or plugin attachments present. Nothing inserted. Copy from Context."
      : result === "requested" ? "Check the draft and attachments before using Send. Approvals are separate."
      : "Could not confirm the draft. Check it before copying from Context.");
  }, [preparation, feedback, room, view, row, decision, context, fallback, chat, handles]);
  const question = !context && !fallback && chat && view.current() ? selectedQuestion(row, picked) : undefined;
  const [recorded, setRecorded] = useState<{ picked: Picked; label: string }>();
  // Follow the selection, not the changing directory rows. A clearance must
  // neither restart the listener nor remount the native composer.
  useLayoutEffect(() => {
    setRecorded(undefined);
    if (chat && picked && question) return chats.whileSelected(chat, () => view.watchChoice(chat, row, picked,
      label => setRecorded(label ? { picked, label } : undefined)));
  }, [chat, picked, context, chats]);
  const [reading, setReading] = useState<Reading>();
  const replying = useRef<string | undefined>(undefined);
  const [dispatched, setDispatched] = useState<Picked>();
  const attempted = !!picked && dispatched === picked;
  // Escape interrupts an agent when the native composer owns the keyboard.
  // Only an explicit press restores it, even if the request clears while reading.
  const [composer, setComposer] = useState(true);
  const attempt = useRef(0);
  // A new card selection returns to chat. A live change while reading clears
  // the text but never puts a Submit button under the reader's finger.
  useLayoutEffect(() => {
    replying.current = undefined;
    setDispatched(undefined);
    setReading(undefined);
  }, [picked]);
  useLayoutEffect(() => {
    setReading(previous => {
      if (typeof previous === "object" && !Array.isArray(previous) && previous.busy) {
        return previous.busy === "waiting" ? "unconfirmed" : "unsent";
      }
      if (previous === "loading" || typeof previous === "object") return question ? "unavailable" : "changed";
      return previous;
    });
    return () => { attempt.current++; };
  }, [picked, question?.id, question?.prompt, row.provider, row.activeTurnId, row.started, row.turnId,
    row.title, row.project, row.workspace, row.requests, label, compact]);
  useLayoutEffect(() => {
    if (!attempted || !follow || !recorded || recorded.picked !== picked) return;
    setDispatched(undefined);
    if (recorded.label !== replying.current) return;
    replying.current = undefined;
    setReading(previous => {
      if (previous !== "unconfirmed" && previous !== "checking") return previous;
      return follow.here ? "another" : undefined;
    });
  }, [attempted, follow, recorded, picked]);
  useLayoutEffect(() => {
    if (reading !== "checking") return;
    const timer = setTimeout(() => setReading(previous => previous === "checking" ? "unconfirmed" : previous), 3500);
    return () => clearTimeout(timer);
  }, [reading, picked]);
  async function readOptions(inline = false) {
    if (!question || !chat || reading) return;
    const token = ++attempt.current;
    const active = () => token === attempt.current && mounted.current && view.current();
    setComposer(false);
    setReading("loading");
    let reply: Reply | undefined;
    const snapshot = await view.readOptions(chat, row, picked, active, inline ? action => { reply = action; } : undefined);
    if (active()) setReading(reply && snapshot ? { reply, question: snapshot[0] } : snapshot ?? "unavailable");
  }
  async function send(choice: Inline) {
    if (reading !== choice || !choice.selected || choice.busy || replying.current) return;
    const token = attempt.current;
    replying.current = choice.selected;
    setReading({ ...choice, busy: "checking" });
    const result = await choice.reply(choice.selected, () => {
      if (token !== attempt.current || !mounted.current || !view.current()) return;
      setDispatched(picked);
      setReading({ ...choice, busy: "waiting" });
    });
    if (token === attempt.current && mounted.current && view.current()) setReading(result);
  }
  // Open on the press, never in response to a late access check. The user
  // can dismiss the sheet even while the host is still checking the chat.
  const [initial, setInitial] = useState<Picked>();
  const preparing = !!initial && initial === picked;
  useLayoutEffect(() => {
    if (!preview?.(row, compact) || fallback) return;
    setComposer(false);
    setInitial(picked);
  }, [picked, preview]);
  useLayoutEffect(() => {
    if (!preparing) return;
    if (chat === null && !context && !fallback && row.pending.length === 1 && selectedQuestion(row, picked)) return;
    setInitial(undefined);
    if (row.pending.length === 1 && question) void readOptions(compact);
    else setReading(fallback ? "fallback" : selectedQuestion(row, picked) ? "unavailable" : "changed");
  }, [preparing, picked, row, chat, context, fallback, question]);
  const sheet = preparing ? "loading" : (reading === "unconfirmed" || reading === "checking") && attempted && follow && recorded?.picked !== picked
    ? "cleared" : reading;
  const parent = visibleRoots(view.rows)(row);
  async function open() {
    if (!navigation?.openAgent || opening) return;
    setOpening(true);
    setFailed(false);
    const ok = await view.open(row, target => {
      if (mounted.current) navigation.openAgent(target);
    });
    if (mounted.current) {
      setFailed(!ok);
      setOpening(false);
    }
  }
  const back = fromStep && room ? task ? "Back to step" : goal ? "Back to goal" : "Back to goals" : "Back to list";
  const linked = assignments.find(link => link.goal === goal && (!task || link.task === task)) ?? assignments[0];
  const next = follow?.next;
  const tab = navigation?.openAgent ? <Pressable disabled={opening} accessibilityRole="button"
    accessibilityState={{ busy: opening, disabled: opening }} onPress={open}
    style={({ pressed }) => [s.button, s.primary, (pressed || opening) && s.pressed]}>
    <Text style={s.primaryText}>{opening ? "Checking access…" : "Open in Paseo chat"}</Text>
  </Pressable> : <Text style={s.caption}>Open this session from the Paseo sidebar.</Text>;
  return <View style={s.fill}>
    <View style={[s.top, { paddingVertical: 0 }, !!sheet && { display: "none" }]}>
      <View style={[s.line, !!question && { justifyContent: "space-between", gap: 2 }]}>
        <Pressable accessibilityRole="button" onPress={() => { close(); if (fromStep) room?.go(goal, task); }}
          style={({ pressed }) => [s.button, s.line, !!question && { flexShrink: 1, paddingHorizontal: 4 }, pressed && s.active]}>
          <Icon name="ArrowLeft" size={16} color={s.strong.color} />
          <Text style={s.strong}>{back}</Text>
        </Pressable>
        {question ? <Pressable accessibilityRole="button" onPress={() => void readOptions()}
          style={({ pressed }) => [s.button, { flexShrink: 1, paddingHorizontal: 0 }, pressed && s.pressed]}>
          <View style={[compact && s.primary, { paddingHorizontal: 10, paddingVertical: 7, borderRadius: 7, maxWidth: "100%" }]}>
            <Text style={compact ? s.primaryText : s.strong}>Read options</Text>
          </View>
        </Pressable> : <View style={s.fill} />}
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: context }} onPress={() => setContext(!context)}
          style={({ pressed }) => [s.button, !!question && { flexShrink: 1, paddingHorizontal: 4 }, pressed && s.active]}>
          <Text style={s.strong}>{context ? "Back to chat" : "Context"}</Text>
        </Pressable>
      </View>
      <Text style={s.strong} numberOfLines={2}>{sourceTitle({ row, parent })}</Text>
      <Text style={s.caption} numberOfLines={compact && !context ? 1 : 2}>
        {row.project} · {row.workspace} · Host: {label}
        {linked && (!compact || context) && ` · ${linked.goal.target}${linked.goal.target === linked.task.title ? "" : ` › ${linked.task.title}`}`}
      </Text>
      <Text accessibilityLiveRegion="polite" style={[s.label, { marginTop: follow ? 6 : 0, marginBottom: 4 }]}>
        {!follow && !row.requests && (row.state === "Waiting" || row.error) ? sessionSignal(row)
          : requestStatus(row, compact && !context && !fallback, follow)}
      </Text>
      {follow && !context && chat && recorded && recorded.picked === picked && view.current() &&
        <Text accessibilityLiveRegion="polite" style={s.strong}>Paseo recorded: {recorded.label}</Text>}
      {follow && !context && chat && attempted && recorded?.picked !== picked && view.current() &&
        <Text accessibilityLiveRegion="polite" style={s.strong}>{unverified}</Text>}
      {follow && <Text style={[s.label, { marginTop: 8, marginBottom: 4 }]}>
        {follow.remaining} pending in {scope}
        {!!finish?.errors && ` · ${finish.errors} error${finish.errors === 1 ? "" : "s"} here`}
      </Text>}
      {finish?.label && <Pressable accessibilityRole="button" onPress={showAll}
        style={({ pressed }) => [s.button, s.active, { marginBottom: 6 }, pressed && s.pressed]}>
        <Text style={s.strong}>{finish.label}</Text>
      </Pressable>}
      {follow && (next ? <Pressable accessibilityRole="button" onPress={advance}
        style={({ pressed }) => [s.button, s.line, s.active, { marginBottom: 6 }, pressed && s.pressed]}>
        <View style={s.fill}>
          <Text style={s.strong} numberOfLines={2}>Next: {sourceTitle(next)}</Text>
          <Text style={s.caption} numberOfLines={2}>{next.request?.kind}
            {nextHost && ` · ${nextHost}`} · {next.row.project} · {next.row.workspace}</Text>
        </View>
        <Icon name="ChevronRight" size={16} color={s.strong.color} />
      </Pressable> : !!follow.here && <Text style={s.caption}>No other matching session in view has pending requests.</Text>)}
      {!context && decision && <Text selectable style={s.body} numberOfLines={2}>
        <Text style={s.label}>Decision · saved without sending · </Text>{decision}
      </Text>}
      {!context && preparation && feedback && <Text accessibilityLiveRegion="polite" style={s.caption}>{feedback}</Text>}
      {!context && !decision && goal && linked?.goal === goal && <Text style={s.caption} numberOfLines={2}>
        Acceptance · {goal.acceptance}
      </Text>}
    </View>
    {failed && <Text style={[s.body, s.note]}>Could not open this session. Refresh and check its status.</Text>}
    {context && <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      {decision && <Text selectable style={s.body}>
        <Text style={s.label}>Decision · {task?.title} · saved without sending{"\n"}</Text>{decision}
      </Text>}
      {assignments.map(({ goal, task }) => <Pressable key={JSON.stringify([goal.goalId, task.taskId])}
        accessibilityRole="button" onPress={() => room?.go(goal, task)} style={({ pressed }) => [s.row, pressed && s.active]}>
        <Text style={s.strong}>{goal.target} › {task.title}</Text>
        <Text style={s.caption}>Acceptance · {goal.acceptance}</Text>
      </Pressable>)}
      {track && <Action label="Track this session" press={() => track(row)} />}
      <SideChat s={s} session={row} rows={view.rows} choose={choose} incomplete={view.partial} />
      {tab}
    </ScrollView>}
    {!context && <View style={[s.fill, !!sheet && { display: "none" }]}>
      {fallback ? <View style={[s.content, { paddingTop: 16, gap: 12 }]}>
        <Text style={s.body}>{fallback}</Text>
        {tab}
      </View> : !preparing && chat && view.current()
        ? <>
          <AgentChat key={chat.key} hostId={chat.hostId} agentId={chat.agentId} composer={composer ? undefined : false} />
          {!composer && <Pressable accessibilityRole="button" onPress={() => setComposer(true)}
            style={({ pressed }) => [s.button, pressed && s.active]}>
            <Text style={s.strong}>Message agent</Text>
          </Pressable>}
        </>
        : <Text style={[s.body, { padding: 14 }]}>Checking session access…</Text>}
    </View>}
    <OptionReader s={s} title={sourceTitle({ row, parent })} reading={sheet}
      step={sheet ? pendingStep(room, view, row) : undefined}
      location={`${row.project} · ${row.workspace} · Host: ${label}`}
      select={(choice, selected) => setReading(current => current === choice && !choice.busy && !replying.current
        ? { ...choice, selected } : current)}
      send={send}
      back={() => { attempt.current++; replying.current = undefined; setInitial(undefined); setReading(undefined); }} />
  </View>;
}

function Room({ hosts, host, layout, theme, navigation, lifetime, chats }: Props) {
  const s = useMemo(() => styles(theme), [theme]);
  const c = theme.colors;
  const [width, setWidth] = useState(0);
  const [filter, setFilter] = useState<Filter>(filters[0]);
  const [query, setQuery] = useState("");
  const [workspace, setWorkspace] = useState<WorkspaceScope>();
  const [choice, setChoice] = useState<Choice>();
  const [showCoverage, setShowCoverage] = useState(false);
  const [expanded, setExpanded] = useState(new Set<string>());
  const listRef = useRef<NativeList<SessionLine>>(null);
  const offset = useRef(0);
  // Goals unmounts the list. Only restore offsets within the same mounted list.
  const attachList = useCallback((list: NativeList<SessionLine> | null) => {
    listRef.current = list;
    if (!list) offset.current = 0;
  }, []);
  useLayoutEffect(() => {
    offset.current = 0;
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    setShowCoverage(false);
  }, [query, filter, workspace]);
  // Run before useDirectory stops its watchers: leave must still be able
  // to reject an invalidated caller via access.current().
  const onLeave = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    chats.leave();
    return lifetime.screen();
  }, [lifetime, chats]);
  useLayoutEffect(() => () => {
    onLeave.current?.();
    onLeave.current = undefined;
  }, []);
  const { views, refresh } = useDirectory(hosts, (serverId, revoked) => {
    if (revoked) {
      setQuery("");
      setWorkspace(current => current?.serverId === serverId ? undefined : current);
    }
    setExpanded(current => collapseHost(current, serverId));
    setChoice(previous => previous?.serverId === serverId ? undefined : previous);
  });
  const online = hosts.some(item => item.serverId === host.id && item.status === "online");
  useLayoutEffect(() => { if (!online) lifetime.clear(); }, [online, lifetime]);
  const wide = !layout.compact && width >= Math.max(880, (theme.fontSize?.base ?? 14) * 62);
  const labels = new Map(hosts.map((host, i) => [host.serverId,
    host.label && host.label !== host.serverId ? host.label : `Host ${i + 1}`]));
  const all = [...views.values()].flatMap(view => view.rows);
  const target = choice && !choice.retired ? selectedSession(choice, views) : undefined;
  const selected = target?.row;
  useLayoutEffect(() => {
    if (choice && !choice.retired && !selected) setChoice({ ...choice, retired: true });
  }, [choice, selected]);
  const lists = new Map(filters.map(item => [item, triage(all, query, item, labels, workspace)]));
  const scopedRow = workspace && all.find(row => inWorkspace(row, workspace));
  const scopeName = scopedRow ? `${scopedRow.project} · ${scopedRow.workspace}${hosts.length > 1 ? ` · ${labels.get(scopedRow.serverId)}` : ""}`
    : "Workspace unavailable";
  const list = lists.get(filter)!;
  const lines = sessionLines(list, filter, query, expanded);
  const hidden = !wide && !!selected;
  useLayoutEffect(() => {
    if (!hidden) listRef.current?.scrollToOffset({ offset: offset.current, animated: false });
  }, [hidden]);
  const missing = !hosts.length || hosts.some(h => views.get(h.serverId)?.missing);
  const scopeMissing = workspace ? views.get(workspace.serverId)?.missing ?? true : missing;
  const links = hosts.some(h => views.get(h.serverId)?.links);
  const incomplete = missing || links;
  const choose = (row: Session, fromStep?: StepOrigin, itemKey?: string, scope?: WorkspaceScope, preparation?: Preparation) => {
    const view = views.get(row.serverId);
    if (!view?.scope || !view.current() || !view.rows.includes(row)) return;
    const picked = pickedRequest(row, itemKey);
    if (scope) setWorkspace({ serverId: scope.serverId, workspaceId: scope.workspaceId });
    setChoice({ serverId: row.serverId, key: row.key, scope: view.scope, fromStep, itemKey, picked, preparation,
      preview: compactPreview(row, picked, !wide) });
  };
  const follow = selected && requestFollowUp(selected, choice?.picked, list);
  const next = follow?.next;
  const elsewhere = workspace && pendingElsewhere(all, workspace, query, labels);
  const showAll = () => { setChoice(undefined); setWorkspace(undefined); };
  const errors = lists.get("Errors")!;
  const finish = selected && workspace && inWorkspace(selected, workspace)
    ? reviewFinish(follow, { filter, query, count: elsewhere, errors: errors.length, missing }) : undefined;
  const detail = target && <Detail key={JSON.stringify([target.view.observation, target.row.key])}
    compact={!wide} row={target.row} label={labels.get(target.row.serverId)!} chats={chats}
    view={target.view} navigation={navigation} fromStep={choice?.fromStep} picked={choice?.picked} preview={choice?.preview}
    preparation={choice?.preparation} finish={finish} showAll={showAll}
    follow={follow} nextHost={next && hosts.length > 1 ? labels.get(next.row.serverId) : undefined}
    scope={`${query.trim() ? "filtered " : ""}${filter}${workspace ? ` · ${scopeName}` : ""}${scopeMissing ? " (partial pages)" : ""}`}
    advance={() => { if (next && target.view.current()) choose(next.row, undefined, next.key); }}
    choose={item => choose(item, choice?.fromStep)} close={() => setChoice(undefined)} s={s} />;

  const listFlex = wide && detail ? 0.65 : 1;
  const listWidth = wide && detail ? width * listFlex / (1 + listFlex) : width;
  const narrowList = listWidth < s.body.fontSize * 36;
  const activeKey = selected && (list.find(item => item.key === choice?.itemKey)?.key ??
    list.find(item => item.row === selected && (!follow || !item.request))?.key);
  function render(item: SessionLine, section = false, permissionsOnly = false) {
    const { row } = item;
    const hostLabel = hosts.length > 1 ? ` · Host: ${labels.get(row.serverId)}` : "";
    if ("summary" in item) {
      return <Pressable accessibilityRole="button" accessibilityState={{ expanded: item.expanded }}
        onPress={() => setExpanded(current => {
          const next = new Set(current);
          if (!next.delete(item.key)) next.add(item.key);
          return next;
        })} style={({ pressed }) => [s.row, { paddingHorizontal: 10, marginTop: 8,
          backgroundColor: c.surface1 }, pressed && s.active]}>
        <View style={s.line}>
          <Text style={[s.strong, s.fill]} numberOfLines={1}>{row.project} · {row.workspace}{hostLabel}</Text>
          <Text style={s.label}>{item.toggle}</Text>
          <Icon name={item.expanded ? "ChevronUp" : "ChevronDown"} size={16} color={c.accent} />
        </View>
        <Text style={s.caption} numberOfLines={1}>{item.summary}</Text>
      </Pressable>;
    }
    const { request, position } = item;
    const active = activeKey === item.key;
    const status = request?.kind ?? row.state;
    const icon = badge(status, theme);
    const duration = turnTime(row, Date.now());
    const stack = !!request && narrowList;
    const number = request && row.requests > 1 ? `${position}/${row.requests}` : "";
    const actionLabel = [!permissionsOnly && (request?.label ?? status), number].filter(Boolean).join(" ");
    const action = <View style={stack ? [s.line, { flexWrap: "wrap", rowGap: 2 }]
      : { alignItems: "flex-end", maxWidth: "38%", minWidth: item.grouped ? 66 : undefined }}>
      {!!actionLabel && <Text style={[request?.label === "Review permission" ? s.caption : s.label,
        { textAlign: stack ? "left" : "right" }]}>{actionLabel}</Text>}
      {duration && <Text style={s.caption}>{duration}</Text>}
    </View>;
    return <Pressable accessibilityRole="button" accessibilityState={{ selected: active }}
      onPress={() => choose(row, undefined, item.key)} style={({ pressed }) => [
        s.row, s.line, !section && request && { backgroundColor: c.surface1 },
        section ? { minHeight: 44, paddingVertical: 6, paddingHorizontal: 8 }
          : { borderLeftWidth: 3, borderLeftColor: active ? c.accent : request ? icon.color : "transparent", paddingHorizontal: 10 },
        (pressed || active) && s.active,
      ]}>
      <Icon {...icon} size={16} />
      {/* Keep the shared action in each row's spoken name without replacing
          the linked step, impact, and prerequisite text from its children. */}
      {permissionsOnly && <Text style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", color: "transparent" }}>
        {request?.label}
      </Text>}
      <View style={[s.fill, { gap: 3 }]}>
        <Text style={s.strong} numberOfLines={section ? undefined : 2}>{item.parent ? row.title : sourceTitle(item)}</Text>
        {(request || row.state === "Waiting" || row.error) && <AssignedStep row={row} parent={item.parent} s={s} />}
        {(row.state === "Waiting" || row.error) && <Text style={s.caption}>{sessionSignal(row)}</Text>}
        {!section && !item.grouped && <Text style={s.label} numberOfLines={1}>{row.project}
          <Text style={s.caption}> · {row.workspace}{hostLabel}</Text>
        </Text>}
        {stack && action}
      </View>
      {!stack && action}
      <Icon name="ChevronRight" color={active ? c.accent : c.foregroundMuted} size={16} />
    </Pressable>;
  }

  const coverage = <View>
    <Text style={s.heading}>Host coverage</Text>
    {!hosts.length && <Text style={s.body}>No hosts configured. Coverage unknown.</Text>}
    {hosts.map(host => {
      const view = views.get(host.serverId)!;
      return <View style={[s.row, view.partial && s.note]} key={host.serverId}>
        <Text style={s.strong}>{labels.get(host.serverId)} · {view.message}</Text>
        {view.sampled && <Text style={s.caption}>Read {time(view.sampled)}</Text>}
      </View>;
    })}
    <Text style={s.caption}>Paseo directory · up to {limit} active sessions per host, including background agents.
      {links && " Requests stay with their source when Factory cannot confirm a parent."}</Text>
  </View>;
  const description: Record<Filter, string> = {
    Open: "Running, starting, waiting and pending requests",
    Attention: "Pending questions and permissions",
    Running: "Sessions with a running turn",
    Waiting: "Sessions waiting on other work",
    Idle: "Idle sessions, not confirmed deliveries",
    Errors: "Session errors and unavailable providers",
    All: "Top-level sessions, including closed, and pending requests",
  };
  const attention = filter === "Attention";
  const pending = list.filter(item => item.request);
  const requests = filter === "Open" || attention ? pending.length : 0;
  const overlap = runningOverlap(lists.get("Running")!);
  const waiting = lists.get("Waiting")!;
  const groups = !workspace && requests ? requestWorkspaces(pending, labels, errors, waiting) : [];
  const guide = !query.trim() && !incomplete ? requestSections(lines, groups, "review") : undefined;
  const grouped = wide && !choice && guide?.fits && width >= 90 * s.body.fontSize ? guide : undefined;
  const scrollGroups = groups.length > (wide && !detail ? 4 : 2);
  function shortcut({ key, label, project, count, serverId, workspaceId, errors, waiting }: typeof groups[number],
    workspaceName?: string, permissionsOnly = false) {
    const pending = `${count} request${count === 1 ? "" : "s"}`;
    const failed = errors ? `${errors} error${errors === 1 ? "" : "s"}` : "";
    const waits = waiting ? `${waiting} waiting` : "";
    const showProject = grouped && label === (hosts.length > 1 ? `${workspaceName} · ${labels.get(serverId)}` : workspaceName);
    const signals = <>
      <Text style={{ color: c.statusDanger }}>{failed}</Text>
      {failed && waits && " · "}
      <Text style={{ color: c.statusWarning }}>{waits}</Text>
    </>;
    return <Pressable key={key} accessibilityRole="button"
      accessibilityLabel={[label, showProject && project, pending, failed, waits].filter(Boolean).join(" · ")}
      onPress={() => { setChoice(undefined); setWorkspace({ serverId, workspaceId }); }}
      style={({ pressed }) => [s.button, { backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border },
        grouped ? [s.line, { flex: 1 }] : scrollGroups ? { width: 13 * s.caption.fontSize } : { flexGrow: 1, flexBasis: 100 },
        pressed && s.active]}>
      {grouped ? <>
        <View style={s.fill}>
          <Text style={s.strong}>{label}</Text>
          {(showProject || permissionsOnly) && <Text style={s.caption}>
            {[showProject && project, permissionsOnly && "Review permission"].filter(Boolean).join(" · ")}
          </Text>}
        </View>
        <View style={{ alignItems: "flex-end" }}>
          <Text style={s.label}>{pending}</Text>
          {!!(failed || waits) && <Text style={s.caption}>{signals}</Text>}
        </View>
        <Icon name="ChevronRight" size={16} color={c.foregroundMuted} />
      </> : <>
        <Text style={[s.label, { textAlign: "center" }]} numberOfLines={2}>{label}</Text>
        <Text style={s.caption}>{pending}</Text>
        <Text style={[s.caption, { textAlign: "center", minHeight: 1.25 * s.caption.fontSize }]}>{signals}</Text>
      </>}
    </Pressable>;
  }
  const shortcuts = !grouped && groups.map(group => shortcut(group));
  const batches = grouped ? <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: 14 }}>
    {grouped.sections.map(({ group, items, permissionsOnly }) => <View key={group.key} style={{ width: "49%" }}>
      <View style={s.line}>
        {shortcut(group, items[0].row.workspace, permissionsOnly)}
        <WorkspaceReview label={group.label} items={items} s={s}
          start={item => choose(item.row, undefined, item.key, group)} />
      </View>
      {items.map(item => <View key={item.key}>{render(item, true, permissionsOnly)}</View>)}
    </View>)}
  </View> : scrollGroups ?
    <ScrollView horizontal contentContainerStyle={{ gap: 6 }} keyboardShouldPersistTaps="handled">{shortcuts}</ScrollView>
    : groups.length > 0 && <View style={[s.line, { flexWrap: "wrap", gap: 6 }]}>{shortcuts}</View>;
  const brief = !detail && filter === "Open" && !query.trim() && <Operations theme={theme} s={s} labels={labels}
    wide={wide} scoped={!!workspace} watch={sessionWatch(lines, errors, waiting)} choose={choose} requests={requests}
    flagged={!!(errors.length || waiting.length)} missing={scopeMissing}
    show={item => { setChoice(undefined); setFilter(item); }} />;
  const empty = <View style={{ alignItems: "flex-start", gap: 8 }}>
    <Text style={s.heading}>{query.trim() ? `No matches in ${filter}` : attention
      ? `No pending questions or permissions${incomplete || workspace ? " in view" : ""}` : `Nothing visible in ${filter}`}</Text>
    {attention ? missing && <Text style={s.body}>Other requests may be missing.</Text>
      : <Text style={s.body}>{description[filter]} from the current host pages.</Text>}
    {(query.trim() || (!workspace && filter !== "All")) && <Pressable accessibilityRole="button"
      onPress={() => query.trim() ? setQuery("") : setFilter(attention ? "Open" : "All")}
      style={({ pressed }) => [s.button, s.active, pressed && s.pressed]}>
      <Text style={s.strong}>{query.trim() ? "Clear search" : attention ? "Show active sessions" : "Show all sessions"}</Text>
    </Pressable>}
  </View>;
  return <View style={s.root} onLayout={event => setWidth(event.nativeEvent.layout.width)}>
    <AssignmentViews.Provider value={views}>
    <ControlRoom s={s} theme={theme} wide={wide} access={roomAccess(host.id, views.get(host.id))}
      chats={chats} openDecision={(row, origin, intent) => choose(row, origin, undefined, undefined, intent)}
      lifetime={lifetime} onLeave={onLeave} clearOrigin={() => setChoice(previous =>
        previous?.fromStep ? { ...previous, fromStep: undefined, preparation: undefined } : previous)}
      goalReason={views.get(host.id)?.goalReason} revoked={views.get(host.id)?.revoked}
      rows={all} labels={labels} incomplete={incomplete} choose={choose} refresh={refresh}
      visible={list.length} mobileDetail={hidden}>
    <View style={[s.fill, wide && { flexDirection: "row" }]}>
      <View style={[s.fill, hidden && { display: "none" }, { flex: listFlex }]}>
        <View style={s.toolbar}>
          <TextInput value={query} onChangeText={(text: string) => { setChoice(undefined); setQuery(text); }} accessibilityLabel="Find sessions"
            autoCorrect={false} autoCapitalize="none" style={[s.search, (!wide || !!detail) && { flexBasis: "100%" }]} placeholderTextColor={c.foregroundMuted}
            placeholder="Find work, host or project" />
          {filters.map(item => <Pressable key={item} accessibilityRole="button"
            accessibilityState={{ selected: filter === item }} onPress={() => { setChoice(undefined); setFilter(item); }}
            style={({ pressed }) => [s.button, (filter === item || pressed) && s.active]}>
            <Text style={filter === item ? s.label : s.caption}>{item} {lists.get(item)!.length}</Text>
          </Pressable>)}
        </View>
        {workspace && <View style={[s.line, { paddingHorizontal: 12 }]}>
          <View style={s.fill}>
            <Text numberOfLines={2} style={s.strong}>{scopeName}</Text>
            <Text style={s.caption}>{elsewhereSummary(elsewhere!, query, missing)}</Text>
          </View>
          <Pressable accessibilityRole="button" onPress={showAll}
            style={({ pressed }) => [s.line, s.button, s.active, pressed && s.pressed]}>
            <Icon name="X" size={16} color={c.foreground} />
            <Text style={s.label}>All workspaces</Text>
          </Pressable>
        </View>}
        {choice && !selected && <Text style={[s.body, s.note]}>Selected session unavailable. Choose another session.</Text>}
        <View style={[s.line, { paddingLeft: 12 }]}>
          <Text accessibilityRole={requests ? "header" : undefined} style={[requests ? s.strong : s.caption, s.fill]}>
            {requests || (wide && filter === "Open") ? `Pending requests · ${requests}` : description[filter]}
            {wide && filter === "Open" && <Text style={s.caption}> · {openSummary(list.length - requests)}</Text>}
            {overlap && <Text style={s.caption}> · {overlap}</Text>}
          </Text>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: showCoverage }}
            accessibilityLabel={incomplete ? "Incomplete host coverage" : "Host coverage"}
            onPress={() => {
              listRef.current?.scrollToOffset({ offset: 0, animated: false });
              setShowCoverage(!showCoverage);
            }} style={({ pressed }) => [s.line, s.button, pressed && s.active]}>
            <Text style={s.label}>{incomplete ? "Coverage" : "Hosts"}</Text>
            <Icon name={showCoverage ? "ChevronUp" : "ChevronDown"} size={16} color={c.foregroundMuted} />
          </Pressable>
        </View>
        {incomplete && <Text style={[s.caption, s.note]}>
          {[missing && "Sessions may be missing", links && "Project or parent links uncertain"].filter(Boolean).join(" · ")}
        </Text>}
        <FlatList ref={attachList} style={s.fill} data={grouped?.remainder ?? lines} keyExtractor={(item: SessionLine) => item.key}
          renderItem={({ item, index }: { item: SessionLine; index: number }) => <>
            {render(item)}
            {!wide && Math.min(requests, groups.length ? 1 : 2) === index + 1 && brief}
          </>}
          onScroll={event => { if (!hidden) offset.current = event.nativeEvent.contentOffset.y; }} scrollEventThrottle={16}
          ListHeaderComponent={<>{showCoverage && coverage}
            {(!!requests || pending.length >= 6) && <QueueContext views={views} pending={pending} guide={guide}
              narrow={narrowList} s={s} labels={labels} start={(item, scope) => choose(item.row, undefined, item.key, scope)} />}
            {batches}
            {!wide && !requests && brief}</>} ListEmptyComponent={grouped ? null : empty}
          contentContainerStyle={s.content} keyboardShouldPersistTaps="handled" />
      </View>
      {wide && brief && <ScrollView style={[s.side, { flexGrow: 0, flexShrink: 0 }]}
        contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">{brief}</ScrollView>}
      {detail && <View style={[s.fill, wide && { borderLeftWidth: 1, borderLeftColor: c.border }]}>{detail}</View>}
    </View>
    </ControlRoom>
    </AssignmentViews.Provider>
  </View>;
}

export function Factory(props: FactoryProps) {
  const hosts = useHosts();
  return <Room key={props.host.id} {...props} hosts={hosts} />;
}

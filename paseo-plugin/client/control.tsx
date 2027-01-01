import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useContext, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Pressable, Text, View } from "react-native";
import type { Goal, GoalWrite, Task } from "../shared/goals.ts";
import { readGoals, writeGoals } from "../shared/rpc.ts";
import { currentOwner, decisionOwner, editDraft, observeBook, refreshDraft, savedDecisionOwner,
  type RoomAccess, type Snapshot } from "./book.ts";
import { Action, RoomContext, type Draft, type Preparation, type RoomProps } from "./room-context.tsx";
import type { embeddedChats } from "./leader.ts";
import { AssignmentViews } from "./operations.tsx";
import type { Session } from "./sessions.ts";
import { Dashboard, Detail } from "./dashboard.tsx";
import { Abandon, Editor } from "./editor.tsx";
import { canAssign, ownerOf } from "./room.ts";
import { replySource } from "./side.ts";
import { recoverable, type FactoryLifetime } from "./lifetime.ts";

type Location = { goalId?: string; taskId?: string };
export function ControlRoom({ access, children, visible, mobileDetail, goalReason, revoked,
  lifetime, onLeave, clearOrigin, chats, openDecision, ...props }: RoomProps & {
  access?: RoomAccess; children: ReactNode; visible: number; mobileDetail: boolean;
  goalReason?: string; revoked?: boolean;
  lifetime: FactoryLifetime; onLeave: RefObject<(() => void) | undefined>; clearOrigin(): void;
  chats: ReturnType<typeof embeddedChats>; openDecision(owner: Session, origin: Location, intent: Preparation): void;
}) {
  const { s, wide, theme: { colors: c }, labels } = props;
  const read = useRpc(readGoals);
  const write = useRpc(writeGoals);
  const observer = useRef<ReturnType<typeof observeBook> | null>(null);
  const preparation = useRef<Preparation | undefined>(undefined);
  const views = useContext(AssignmentViews);
  const view = access && views?.get(access.scope.hostId);
  const interrupted = useRef<{ identity: string; request: GoalWrite } | undefined>(undefined);
  const [unknown, setUnknown] = useState(false);
  const [record, setRecord] = useState<{ access: RoomAccess; snapshot: Snapshot }>();
  const [page, setPage] = useState<"goals" | "sessions">();
  const [location, setLocation] = useState<Location>({});
  const [query, setQuery] = useState("");
  const [form, setDraft] = useState<Draft>();
  const [notice, setNotice] = useState("");
  const snapshot = record && access === record.access ? record.snapshot : {};
  const { goals, book, receipt, recordedLink, error, warning } = snapshot;
  const draft = book && access?.writable && form?.identity === access.identity ? form : undefined;
  const firstAccess = useRef(true);
  useLayoutEffect(() => {
    onLeave.current = access && draft && !revoked && !goalReason && !unknown && draft.edited && recoverable(draft, snapshot)
      ? () => lifetime.leave(draft, access, snapshot) : undefined;
  });
  function discard() {
    onLeave.current = undefined;
    lifetime.clear();
  }
  useLayoutEffect(() => {
    function reset() {
      setPage(undefined);
      setLocation({});
      setQuery("");
      setNotice("");
    }
    reset();
    setRecord(undefined);
    // Missing access is not proof of a new caller. Keep only the screen's
    // private input and pending request, never a previous book or directory.
    const pending = interrupted.current;
    interrupted.current = undefined;
    if (pending) setUnknown(true);
    if (revoked || goalReason || access) {
      setDraft(previous => access?.writable && previous?.identity === access.identity ? previous : undefined);
    }
    // undefined while connecting; the directory sets revoked (including
    // false on an unconfirmed caller) when an observation fails.
    if (revoked !== undefined || goalReason || !firstAccess.current) lifetime.clear();
    if (revoked || goalReason) return;
    if (!access) {
      interrupted.current = pending;
      return;
    }
    const resume = pending && access.writable && pending.identity === access.identity ? pending.request : undefined;
    const resuming = !!resume;
    lifetime.authorize(access);
    let recover = firstAccess.current && !pending;
    firstAccess.current = false;
    const watcher = observeBook(access, { read, write }, next => {
      const restored = recover ? lifetime.take(access, next) : undefined;
      recover = false;
      if (!next.saving && !next.directDecision) preparation.current?.ticket.cancel();
      if (!next.book || next.saving || next.uncertain || next.warning || next.error) discard();
      setRecord({ access, snapshot: next });
      setDraft(previous => previous ? refreshDraft(previous, access, next) : restored);
      if (restored) {
        setPage("goals");
        setLocation({ goalId: restored.goalId, taskId: restored.taskId });
        setNotice("Restored unsent edits. Review before saving.");
      }
      if (!next.book) {
        reset();
        if (observer.current?.pending()) setUnknown(true);
      } else if (next.uncertain || next.receipt || next.recordedLink || resuming) setUnknown(false);
    }, resume);
    observer.current = watcher;
    return () => {
      preparation.current?.ticket.cancel();
      preparation.current = undefined;
      watcher.stop();
      const request = watcher.pending();
      if (request) interrupted.current = { identity: access.identity, request };
      observer.current = null;
    };
  }, [access, read, write, revoked, goalReason, lifetime]);
  function go(goal?: Goal, task?: Task) {
    clearOrigin();
    setPage("goals");
    setLocation({ goalId: goal?.goalId, taskId: task?.taskId });
    setNotice("");
  }
  function edit(kind: Draft["kind"], goal?: Goal, task?: Task, proposal?: Draft["proposal"], session?: Session) {
    if (!book || !access?.writable || !access.current() || draft || snapshot.saving || snapshot.uncertain) return;
    if (kind === "track" && (!session || !props.rows.includes(session) || !canAssign(session, book.hostId))) return;
    const seed = session?.title.slice(0, 512) ?? "";
    const owner = session ? { agentId: session.id, workspaceId: session.workspaceId! } :
      kind === "assign" && goal && task ? currentOwner(goal, task.taskId, snapshot.unlinked) : undefined;
    setNotice("");
    const requestId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
    setPage("goals");
    setUnknown(false);
    setDraft({ kind, goalId: goal?.goalId, taskId: task?.taskId, proposal, identity: access.identity,
      revision: book.revision, requestId, sessionKey: session?.key, fields: {
        target: goal?.target ?? seed, acceptance: goal?.acceptance ?? "", title: task?.title ?? proposal?.title ?? seed,
        owner,
        dependsOn: task?.dependsOn ?? (proposal ? [proposal.prerequisite] : []),
        status: task?.status ?? "planned", artifact: task?.artifact ?? "", reason: "", evidence: "",
        search: "", ownerQuery: "",
      } });
  }
  function update(fields: Partial<Draft["fields"]>) {
    setDraft(previous => previous && previous.requestId === draft?.requestId ?
      editDraft(previous, fields) : previous);
  }
  function abandon() {
    preparation.current = undefined;
    discard();
    observer.current?.abandon();
    setDraft(undefined);
    setNotice("Save abandoned. The original request may still arrive.");
  }
  useLayoutEffect(() => {
    const recorded = receipt ?? recordedLink;
    if (!draft || draft.requestId !== recorded || !book) return;
    const event = book.events[draft.revision];
    if (event?.requestId !== recorded) return;
    const end = draft.revision + (draft.kind === "track" ? 3 : 1);
    const change = book.events[end - 1].change;
    const intent = preparation.current;
    preparation.current = undefined;
    const owner = intent?.ticket.current() && access && savedDecisionOwner({ access, snapshot }, view, intent);
    const origin = { goalId: change.goalId, taskId: "taskId" in change ? change.taskId : undefined };
    clearOrigin();
    discard();
    setLocation(origin);
    setDraft(undefined);
    if (owner && intent) {
      openDecision(owner, origin, intent);
      setPage("sessions");
      return;
    }
    intent?.ticket.cancel();
    setPage("goals");
    const subject = draft.kind === "track" ? "Goal and first step saved" : "Link request recorded";
    const message = intent ? ". Message not prepared. Check the owner and copy the decision manually."
      : change.kind === "decide" ? ". Decision only. No message prepared or sent." : "";
    setNotice(recordedLink ? `${subject} · revision ${end}. Session link not visible. Owner unconfirmed. Refresh hosts to check.`
      : `Saved · revision ${end}${message}`);
  }, [receipt, recordedLink, draft, book]);
  // Loading a goal book must not replace the operator's Open queue.
  const showing = !!book && (page ? page === "goals" : !!draft);
  const selected = goals?.find(goal => goal.goalId === location.goalId);
  const task = selected?.tasks.find(step => step.taskId === location.taskId);
  const editing = goals?.find(goal => goal.goalId === draft?.goalId);
  const step = editing?.tasks.find(item => item.taskId === draft?.taskId);
  const recipient = access && draft?.kind === "decide" && draft.revision === book?.revision && !unknown &&
    !draft.fields.submitted ? decisionOwner({ access, snapshot }, view, draft) : undefined;
  function save(request: GoalWrite, prepare = false) {
    const watcher = observer.current;
    if (!watcher || snapshot.saving || (watcher.pending() && watcher.pending() !== request)) return;
    // A retry keeps the cancelled intent for the receipt, never for insertion.
    if (preparation.current?.request !== request) preparation.current = undefined;
    else preparation.current.ticket.cancel();
    if (prepare && recipient && access && view?.observation && request.change.kind === "decide" &&
        decisionOwner({ access, snapshot }, view, request.change) === recipient) {
      preparation.current = { access, request, ownerKey: recipient.key, ticket: chats.prepare(recipient, view.observation) };
    }
    discard();
    void watcher.save(request);
  }
  const source = editing?.tasks.find(item => item.taskId === draft?.proposal?.prerequisite);
  const lostSource = !!draft?.proposal && (!book || !editing || !source || !!warning ||
    draft.proposal.source !== replySource(book, editing, source, props.rows));
  useLayoutEffect(() => {
    if (draft?.kind === "assign" && draft.fields.owner && book && !ownerOf(draft.fields.owner, book.hostId, props.rows)) {
      update({ owner: undefined });
    }
  }, [draft, book, props.rows]);
  useLayoutEffect(() => {
    if (!lostSource || warning || snapshot.saving || snapshot.uncertain || receipt === draft?.requestId) return;
    setDraft(undefined);
    setNotice("The reply source changed. Check the step again.");
  }, [lostSource, warning, snapshot.saving, snapshot.uncertain, receipt, draft]);
  const refresh = () => { props.refresh(); void observer.current?.refresh(); };
  const choose = (row: Session, origin?: Location, itemKey?: string) => {
    props.choose(row, showing ? origin ?? location : undefined, itemKey);
    setPage("sessions");
  };
  const host = access && labels.get(access.scope.hostId);
  function tab(label: string, press: () => void, active = false, disabled = false) {
    return <Pressable accessibilityRole="button" accessibilityLabel={label}
      accessibilityState={{ selected: active, disabled }} disabled={disabled} onPress={press}
      style={({ pressed }) => [s.button, !wide && { paddingHorizontal: 6 },
        (pressed || active) && s.active, disabled && s.pressed]}>
      {label === "New goal" && !wide ? <Icon name="Plus" color={c.foreground} size={19} />
        : <Text style={active ? s.strong : s.body}>{label}</Text>}
    </Pressable>;
  }
  const count = `${goals?.length} ${goals?.length === 1 ? "goal" : "goals"}`;
  const summary = showing ? `Host: ${host} · ${count} · Revision ${book.revision}`
    : `${visible} ${visible === 1 ? "result" : "results"}`;
  const value = access && goals && book && { ...props, access, goals, book, snapshot, go, edit, choose, refresh,
    track: access.writable && !draft && !snapshot.saving && !snapshot.uncertain && !warning
      ? (row: Session) => edit("track", undefined, undefined, undefined, row) : undefined,
    readFresh: async () => observer.current?.refresh() };
  return <>
    {(showing || !mobileDetail || !!snapshot.uncertain) && <View style={[s.top, { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: wide ? 8 : 1,
      paddingHorizontal: wide ? 14 : 6 }]}>
      {wide && <Icon name="Factory" color={c.accent} size={22} />}
      <View style={{ flexGrow: 1, flexBasis: wide ? 250 : 70, minWidth: 65, flexDirection: wide ? "row" : "column",
        alignItems: wide ? "center" : "flex-start", gap: wide ? 12 : 1 }}>
        <Text style={wide ? s.title : s.strong}>Factory</Text>
        <Text numberOfLines={1} style={s.caption}>{wide || !showing ? summary : count}</Text>
      </View>
      {tab("Goals", () => {
        if (showing) { go(); setQuery(""); }
        setPage("goals");
      }, showing, !book || (!!draft && showing))}
      {tab("Sessions", () => setPage("sessions"), !showing, !!draft && !snapshot.uncertain)}
      {access?.writable && !draft && tab("New goal", () => edit("create"), false, !book)}
      <Pressable accessibilityRole="button" accessibilityLabel="Refresh hosts" onPress={refresh}
        style={({ pressed }) => [s.button, pressed && s.active]}>
        <Icon name="RefreshCw" size={18} color={c.foreground} />
      </Pressable>
    </View>}
    {(warning || (!book && error)) && <Text style={[s.caption, s.note]}>{warning ?? error}</Text>}
    {!!goalReason && <Text style={[s.caption, s.note]}>{goalReason}</Text>}
    {unknown && <Text style={[s.caption, s.note]}>Save outcome unknown. Check the original account before making another change.</Text>}
    {!showing && !!snapshot.uncertain && <Text style={[s.caption, s.note]}>Save unconfirmed. Open Goals to check it.</Text>}
    {book && access && !access.writable && <Text style={[s.caption, s.note]}>Goals are read only for this account.</Text>}
    {!showing && <RoomContext.Provider value={value ?? null}>{children}</RoomContext.Provider>}
    {showing && value && <RoomContext.Provider value={value}>
      {draft && (snapshot.saving || snapshot.uncertain || (draft.edited && (!recoverable(draft, snapshot) || unknown))) &&
        <Text style={[s.caption, s.note]}>{snapshot.saving || snapshot.uncertain
          ? "Stay in Factory until the save is confirmed. Leaving loses the request status."
          : "Save before leaving Factory. Paseo Back discards these edits."}</Text>}
      {!!notice && <Text style={[s.label, { padding: 8, color: receipt ? c.statusSuccess : c.foreground }]}>{notice}</Text>}
      {lostSource ? <View style={s.content}>
        <Text style={s.body}>{snapshot.saving ? "Saving…" : snapshot.uncertain ?
          (warning ? "Save outcome unknown." : "Source changed. Save outcome unknown.") : "Refresh hosts to check the reply source."}</Text>
        {snapshot.uncertain && <><Action label="Check save" press={refresh} /><Abandon abandon={abandon} /></>}
        {!snapshot.uncertain && !snapshot.saving && <Action label="Cancel" press={() => { discard(); setDraft(undefined); }} />}
      </View> : draft ? <Editor draft={draft} goal={editing} task={step} update={update} abandon={abandon}
        recipient={recipient} save={save} cancel={() => {
          preparation.current = undefined;
          discard();
          setNotice("");
          if (draft.sessionKey) setPage("sessions");
          setDraft(undefined);
        }} />
        : selected ? <Detail key={JSON.stringify(location)} goal={selected} task={task} /> : null}
    </RoomContext.Provider>}
    {value && <RoomContext.Provider value={value}>
      <Dashboard query={query} setQuery={setQuery} hidden={!showing || !!selected || !!draft} />
    </RoomContext.Provider>}
  </>;
}

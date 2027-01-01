import { limit, sessions, type PaseoAgentListResult, type PaseoApi, type Session } from "./sessions.ts";
import type { RoomAccess } from "./book.ts";
import { choiceSource, readQuestion, recordedChoice, replyForm, selectedQuestion, type Picked, type Question } from "./questions.ts";

type PaseoAgentListOptions = NonNullable<Parameters<PaseoApi["agents"]["list"]>[0]>;
type Subscription = NonNullable<PaseoAgentListResult["subscription"]>;
type Target = { serverId: string; agentId: string };
// Keep the checked handle distinct from directory IDs without retaining a
// registry of open chats or any question data.
class CheckedChat {
  #checked = true;
  static valid(chat: CheckedChat) {
    return chat instanceof CheckedChat && #checked in chat;
  }
  readonly hostId: string;
  readonly agentId: string;
  readonly key: string;

  constructor(row: Session, observation: number) {
    this.hostId = row.serverId;
    this.agentId = row.id;
    this.key = JSON.stringify([observation, row.key]);
    Object.freeze(this);
  }
}
export type Reply = (label: string, dispatched?: () => void) => Promise<"unsent" | "checking" | "unconfirmed">;
// Multiple mounted screens may observe the same request, including across a reconnect.
// Retain only its address, and only while a press is outstanding.
const replying = new Set<string>();
type Watch = {
  sample(page: PaseoAgentListResult): void; stop(): void;
  changed(agentId: string, removed: boolean): void;
  ready: Promise<void>;
  offer(chat: CheckedChat, picked: Picked, live: Session, page: PaseoAgentListResult, open: () => boolean): Reply | undefined;
};
export type HostView = {
  rows: Session[];
  partial: boolean;
  missing: boolean;
  links: boolean;
  message: string;
  sampled?: number;
  scope?: object;
  viewer?: string;
  observation?: number;
  goals?: RoomAccess;
  goalReason?: string;
  revoked?: boolean;
  current(): boolean;
  open(row: Session, navigate: (target: Target) => void): Promise<boolean>;
  readOptions(chat: CheckedChat, row: Session, picked: Picked, active: () => boolean,
    offer?: (reply: Reply) => void): Promise<Question[] | undefined>;
  watchChoice(chat: CheckedChat, row: Session, picked: Picked, show: (label?: string) => void): () => void;
};

export type SessionChoice = { serverId: string; key: string; scope: object };

export function selectedSession(choice: SessionChoice, views: ReadonlyMap<string, HostView>) {
  const view = views.get(choice.serverId);
  if (!view || view.scope !== choice.scope || !view.current()) return;
  const row = view.rows.find(item => item.serverId === choice.serverId && item.key === choice.key);
  if (row) return { row, view };
}

let observations = 0;
export async function checkedChat(hostId: string, view: HostView, row: Session) {
  if (!hostId || hostId !== row.serverId || !view.observation) return;
  let matches = false;
  const allowed = await view.open(row, ({ serverId, agentId }) => {
    matches = serverId === hostId && agentId === row.id;
  });
  if (allowed && matches && view.current()) return new CheckedChat(row, view.observation);
}

const query: PaseoAgentListOptions = {
  scope: "active", includeBackground: true, page: { limit },
  sort: [{ key: "status_priority", direction: "asc" }, { key: "created_at", direction: "desc" }],
  timeout: 10000,
};

const missingRead = new Error("Missing workspace.read permission");
const changedAccount = new Error("Account or permissions changed");

export async function identity(client: PaseoApi) {
  const { currentAccount: account } = await client.access.status();
  if (!account.id?.trim()) throw Error();
  if (!account.permissions.includes("workspace.read")) throw missingRead;
  return {
    key: JSON.stringify([account.id, account.service, [...account.permissions].sort()]),
    accountId: account.id,
    owner: account.service === false && account.permissions.includes("daemon.manage"),
    writable: account.permissions.includes("workspace.write"),
  };
}

export function unavailable(message: string): HostView {
  return { rows: [], partial: true, missing: true, links: false, message, current: () => false,
    open: async () => false, readOptions: async () => undefined, watchChoice: () => () => {} };
}

// Each mounted host owns one observation. The borrowed API belongs to Paseo, not to this screen.
export function observeHost(serverId: string, getClient: (id: string) => PaseoApi, publish: (view: HostView) => void) {
  let stopped = false;
  let active: ReturnType<typeof observe> | undefined;

  function observe(client: PaseoApi) {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let subscription: Subscription | undefined;
    let unsubscribe: (() => void) | undefined;
    let account: string;
    let goals: RoomAccess | undefined;
    let subscriptionId: string | null;
    let visible = new Map<string, Session>();
    let choice: Watch | undefined;
    let canReply = false;
    let reading = false;
    let pending: "manual" | "event" | undefined;
    let nextEventRead = 0;
    let queued: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const scope = {};
    const observation = ++observations;

    function release() {
      if (signal.aborted) return;
      clearTimeout(deadline);
      clearTimeout(queued);
      choice?.stop();
      unsubscribe?.();
      lifetime.abort();
      void subscription?.release().catch(() => {});
    }

    function invalidate(error?: unknown) {
      if (signal.aborted) return;
      release();
      active = undefined;
      publish({ ...unavailable(error === missingRead ? missingRead.message : "Could not read host"),
        revoked: error === missingRead || error === changedAccount });
    }

    function current() {
      if (signal.aborted || stopped) return false;
      try {
        return getClient(serverId) === client && (!subscription ||
          (!!subscriptionId && subscription.subscriptionId === subscriptionId));
      } catch {
        return false;
      }
    }

    async function check() {
      if (!current()) throw Error();
      const { key } = await identity(client);
      if (!current()) throw Error();
      if (key !== account) throw changedAccount;
    }

    async function withTarget<T>(rows: Session[], row: Session,
      visit: (live: Session, page: PaseoAgentListResult) => T, selected?: () => boolean) {
      const available = () => current() && visible.has(row.key) && (!selected || selected());
      if (!rows.includes(row) || !available()) return;
      let page: PaseoAgentListResult;
      let live: Session | undefined;
      try {
        await check();
        if (!available()) return;
        try {
          page = await client.agents.list({ ...query, signal });
        } catch (error) {
          // Only an optional detail read's local timeout can leave the checked chat
          // mounted. The finally check still runs; RPC denials fail closed.
          if (selected && error instanceof Error && error.name === "DaemonConnectionError" &&
              "code" in error && error.code === "DAEMON_REQUEST_TIMEOUT") return;
          throw error;
        } finally {
          // A denied page can be the first sign the caller lost access.
          await check();
        }
        if (!available()) return;
        live = sessions(serverId, page).rows.find(item => item.key === row.key);
        if (!live) {
          // A missing target need not mean a lost caller. Keep the healthy observation.
          refresh();
          return;
        }
      } catch (error) {
        invalidate(error);
        return;
      }
      try {
        return visit(live, page);
      } catch {
        // A navigation or form error is not an access failure.
        return;
      }
    }

    // One live listener for the active card. The timeline can supply a candidate
    // label, but only a subsequent checked directory sample can disclose it.
    function watchChoice(rows: Session[], chat: CheckedChat, row: Session, picked: Picked,
      show: (label?: string) => void) {
      if (!picked || !selectedQuestion(row, picked) || !CheckedChat.valid(chat) ||
          chat.hostId !== serverId || chat.agentId !== row.id || chat.key !== JSON.stringify([observation, row.key]) ||
          !current() || !rows.includes(row) || visible.get(row.key) !== row) return () => {};
      choice?.stop();
      const { id } = picked;
      let source: ReturnType<typeof choiceSource>;
      let releaseTimeline: (() => void) | undefined;
      let ready = false;
      let label: string | undefined;
      let shown = false;
      let identityKey: string | undefined;
      let expectedQuestions: string | undefined;
      let attemptedAnswer: string | undefined;
      let timelineCurrent = () => false;
      let checking = false;
      let attached!: () => void;
      const watch: Watch = { sample, stop, offer, ready: new Promise<void>(resolve => { attached = resolve; }),
        // Never trust a delta as evidence for a reply. Even an ordinary update
        // racing the press invalidates the final read.
        changed(agentId, removed) {
          if (agentId === row.id && (removed || checking)) stop();
        },
      };
      choice = watch;
      const active = () => choice === watch && current();
      function handle() {
        const ref = client.agents.ref(row.id);
        const address = ref.address;
        if (ref.id === row.id && address?.agentId === row.id && address.serverId === serverId &&
            typeof ref.respondToPermission === "function") return ref;
      }
      function offer(target: CheckedChat, selected: Picked, live: Session, page: PaseoAgentListResult,
        open: () => boolean): Reply | undefined {
        const address = JSON.stringify([serverId, row.id, id]);
        const eligible = () => ready && !label && !!identityKey && active() && open() && timelineCurrent();
        if (expectedQuestions || replying.has(address) || target !== chat || selected !== picked ||
            !eligible() || !samePending(live)) return;
        const preview = replyForm(page, live, id);
        if (!preview || preview.key !== identityKey || !handle()) return;
        expectedQuestions = JSON.stringify(preview.questions);
        let used = false;
        return async (answer, dispatched) => {
          if (used || replying.has(address) || !eligible() || !source?.form.labels.includes(answer)) return "unsent";
          used = true;
          replying.add(address);
          checking = true;
          try {
            const waited = await withTarget(rows, row, (fresh, latest) => {
              const next = replyForm(latest, fresh, id);
              if (!next || next.key !== identityKey || !samePending(fresh) || !next.form.labels.includes(answer)) return;
              const ref = handle();
              if (!ref || !eligible()) return;
              const { header, question } = next.form;
              checking = false;
              attemptedAnswer = answer;
              try {
                return ref.respondToPermission({ requestId: id, wait: true, response: {
                  behavior: "allow", updatedInput: { questions: next.questions, answers: { [header]: answer, [question]: answer } },
                } }).then(() => true);
              } finally {
                // The live directory can clear before wait resolves, even on a dropped form.
                dispatched?.();
              }
            }, eligible);
            // Wait can match another caller. Give the live watcher time for a
            // checked disappearance, but never use wait itself as a receipt.
            if (waited && active()) return "checking";
          } catch {
            return attemptedAnswer ? "unconfirmed" : "unsent";
          } finally {
            checking = false;
            replying.delete(address);
          }
          return attemptedAnswer ? "unconfirmed" : "unsent";
        };
      }
      function stop() {
        if (choice !== watch) return;
        choice = undefined;
        attached();
        identityKey = undefined;
        expectedQuestions = undefined;
        source = undefined;
        label = undefined;
        if (shown) show(undefined);
        try { releaseTimeline?.(); } catch { /* The host may have released it already. */ }
      }
      function samePending(live: Session) {
        return selectedQuestion(live, picked) && live.provider === row.provider && live.activeTurnId === row.activeTurnId &&
          live.started === row.started && live.turnId === row.turnId && live.pending.every(item => item.id?.trim());
      }
      function sample(page: PaseoAgentListResult) {
        try {
          const live = visible.get(row.key);
          if (!live || live.provider !== row.provider || live.pending.some(item => !item.id?.trim()) ||
              (expectedQuestions && !timelineCurrent())) return stop();
          if (live.pending.some(item => item.id === id)) {
            if (shown || !samePending(live) || (identityKey && replyForm(page, live, id)?.key !== identityKey) ||
                (source && JSON.stringify(choiceSource(page, live, id)) !== JSON.stringify(source))) stop();
            return;
          }
          if (!label || (live.activeTurnId ? live.activeTurnId !== row.activeTurnId :
              live.turnId !== (row.activeTurnId ?? row.turnId))) return stop();
          if (!shown) {
            source = undefined;
            identityKey = expectedQuestions = undefined;
            shown = true;
            show(label);
          }
        } catch { stop(); }
      }
      void withTarget(rows, row, (live, page) => {
        if (!samePending(live)) return;
        if (canReply && row.pending.length === 1 && row.title === live.title && row.project === live.project &&
            row.workspace === live.workspace && row.started === live.started && row.turnId === live.turnId &&
            row.status === live.status && !row.error) identityKey = replyForm(page, live, id)?.key;
        return choiceSource(page, live, id);
      },
        active).then(result => {
        if (!active() || !result) return stop();
        source = result;
        const unsubscribe = client.agents.ref(row.id).timeline.subscribe(message => {
          if (!active()) return stop();
          try {
            if (message.agentId !== row.id) return;
            const event = message.event;
            // New requests may reuse the ID. Do not inspect their payloads.
            if (["reset", "subscription_restored", "replacement", "rewind", "error",
              "thread_started", "turn_started", "permission_requested", "turn_canceled", "turn_failed"].includes(event.type)) return stop();
            if (event.type === "turn_completed") identityKey = undefined;
            if (event.type !== "permission_resolved" || event.requestId !== id) return;
            if (!ready || label || !source || event.provider !== source.provider ||
                ("turnId" in event && event.turnId !== source.turn)) return stop();
            if (expectedQuestions && !timelineCurrent()) return stop();
            label = recordedChoice(event.resolution, source, expectedQuestions);
            if (!label || (attemptedAnswer && label !== attemptedAnswer)) stop();
          } catch { stop(); }
        });
        releaseTimeline = unsubscribe;
        void unsubscribe.ready.then(() => {
          if (!active()) return stop();
          const timelineId = unsubscribe.subscriptionId;
          timelineCurrent = () => !!timelineId && timelineId === unsubscribe.subscriptionId;
          ready = true;
          attached();
        }).catch(stop);
        if (!active()) unsubscribe();
      }).catch(stop);
      return stop;
    }

    // One leading read, then one trailing read per second. Never defer a caller's refresh.
    function changed() {
      if (signal.aborted) return;
      if (!current()) return refresh();
      if (reading) {
        pending ??= "event";
        return;
      }
      if (queued !== undefined) return;
      const delay = Math.min(1000, nextEventRead - Date.now());
      if (delay > 0) {
        queued = setTimeout(() => { queued = undefined; changed(); }, delay);
        return;
      }
      nextEventRead = Date.now() + 1000;
      refresh();
    }

    async function read() {
      if (signal.aborted) return;
      clearTimeout(queued);
      queued = undefined;
      if (reading) {
        pending = "manual";
        return;
      }
      reading = true;
      deadline = setTimeout(invalidate, 20000);
      try {
        if (!subscription) {
          const identityAtStart = await identity(client);
          account = identityAtStart.key;
          canReply = identityAtStart.owner && identityAtStart.writable;
          if (identityAtStart.owner) goals = {
            scope: { hostId: serverId, accountId: identityAtStart.accountId },
            identity: JSON.stringify([serverId, account]),
            writable: identityAtStart.writable,
            current,
            async check() {
              try {
                await check();
                return current();
              } catch (error) {
                invalidate(error);
                return false;
              }
            },
          };
          if (!current()) throw Error();
          const result = await client.agents.list({ ...query, subscribe: {}, signal });
          if (signal.aborted) {
            void result.subscription.release().catch(() => {});
            return;
          }
          subscription = result.subscription;
          subscriptionId = subscription.subscriptionId;
          if (!current()) throw Error();
          void subscription.closed.then(invalidate);
          // Paseo replays the initial snapshot synchronously. A later one means reattachment.
          let attaching = true;
          unsubscribe = subscription.subscribe({
            snapshot() {
              if (!attaching && !signal.aborted) {
                invalidate();
                refresh();
              }
            },
            update(message) {
              if (message.type !== "agent_update") return;
              const { payload } = message;
              if (payload?.kind === "remove") choice?.changed(payload.agentId, true);
              if (payload?.kind === "upsert") choice?.changed(payload.agent.id, false);
              changed();
            },
            error: invalidate,
          });
          attaching = false;
        }
        // Read after attaching to close the subscribe/ready gap. Never merge an unscoped delta.
        await check();
        const page = await client.agents.list({ ...query, signal });
        const sampled = Date.now();
        await check();
        if (!current()) throw Error();
        const directory = sessions(serverId, page);
        const { rows } = directory;
        visible = new Map(rows.map(row => [row.key, row]));
        choice?.sample(page);
        publish({
          ...directory, sampled, scope, viewer: account, observation, goals, current,
          goalReason: goals ? undefined : "Goals require an owner account with daemon.manage and workspace.read.",
          async open(row, navigate) {
            return await withTarget(rows, row, () => {
              navigate({ serverId, agentId: row.id });
              return true;
            }) ?? false;
          },
          watchChoice: (chat, row, picked, show) => watchChoice(rows, chat, row, picked, show),
          async readOptions(chat, row, picked, active, offer) {
            const request = selectedQuestion(row, picked);
            if (!request || !CheckedChat.valid(chat) || chat.hostId !== serverId || chat.agentId !== row.id ||
                chat.key !== JSON.stringify([observation, row.key])) return;
            const watch = offer && canReply ? choice : undefined;
            if (watch) {
              // A missing timeline must not block opening the native form.
              let timer: ReturnType<typeof setTimeout>;
              await Promise.race([watch.ready, new Promise<void>(done => { timer = setTimeout(done, 2000); })]);
              clearTimeout(timer!);
            }
            // A directory refresh replaces every row, even when only a sibling changed.
            const sameQuestion = (candidate?: Session) => {
              if (!candidate || candidate.key !== row.key) return false;
              const next = selectedQuestion(candidate, picked);
              return !!next && next.id === request.id && next.kind === request.kind && next.prompt === request.prompt;
            };
            return withTarget(rows, row, (live, page) => {
              if (!sameQuestion(live)) return;
              const snapshot = readQuestion(page, live, request.id);
              if (snapshot && offer && watch && choice === watch) {
                const reply = watch.offer(chat, picked, live, page, active);
                if (reply) offer(reply);
              }
              return snapshot;
            }, () => active() && sameQuestion(visible.get(row.key)));
          },
        });
      } catch (error) {
        invalidate(error);
      } finally {
        clearTimeout(deadline);
        reading = false;
        if (pending && !signal.aborted) {
          const followUp = pending === "manual" ? refresh : changed;
          pending = undefined;
          followUp();
        }
      }
    }
    return { current, release, read };
  }

  function refresh() {
    if (stopped) return;
    if (!active?.current()) {
      active?.release();
      active = undefined;
      try {
        active = observe(getClient(serverId));
      } catch {
        publish(unavailable("Could not read host"));
        return;
      }
      publish(unavailable("Checking access…"));
    }
    void active.read();
  }
  refresh();
  return {
    refresh,
    stop() {
      stopped = true;
      active?.release();
    },
  };
}

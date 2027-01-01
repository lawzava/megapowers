import type { PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { refreshDraft, type RoomAccess, type Snapshot } from "./book.ts";
import type { Draft } from "./room-context.tsx";

export const screenId = "factory";
const lifetimeMs = 120_000;

export function recoverable(draft: Draft, snapshot: Snapshot) {
  return !draft.fields.submitted && !draft.proposal && !draft.sessionKey &&
    !draft.fields.owner && !draft.fields.ownerQuery && draft.kind !== "track" && draft.kind !== "assign" &&
    !snapshot.saving && !snapshot.uncertain && !snapshot.warning && !snapshot.error &&
    snapshot.receipt !== draft.requestId;
}

function matches(draft: Draft, access: RoomAccess, snapshot: Snapshot) {
  const { book, goals } = snapshot;
  if (!book || !goals || !access.writable || !access.current() || !access.identity ||
      access.identity !== draft.identity || access.scope.hostId !== book.hostId ||
      access.scope.accountId !== book.accountId || book.revision < draft.revision ||
      book.events.some(event => event.requestId === draft.requestId) || !recoverable(draft, snapshot)) return false;
  const goal = goals.find(item => item.goalId === draft.goalId);
  return draft.kind === "create" || !!goal && (!draft.taskId || goal.tasks.some(item => item.taskId === draft.taskId));
}

// One instance per host installation. Never hold the directory, account API,
// book, pending request or a callback into an unmounted screen here.
export function factoryLifetime() {
  let disposed = false;
  let active = 0;
  let sidebars = 0;
  let screens = 0;
  let slot: { draft: Draft; hostId: string; accountId: string; expires: number;
    revision: number; lastRequest?: string } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function clear() {
    clearTimeout(timer);
    timer = undefined;
    slot = undefined;
  }
  function authorize(access: RoomAccess) {
    if (slot && (!access.writable || !access.current() || slot.draft.identity !== access.identity ||
        slot.hostId !== access.scope.hostId || slot.accountId !== access.scope.accountId)) clear();
  }
  return {
    screen() {
      screens++;
      return () => { screens--; };
    },
    sidebar(current: string | null) {
      sidebars++;
      if (current === screenId) active++;
      return () => {
        sidebars--;
        if (current === screenId) active--;
      };
    },
    open(openScreen: (input: PluginOpenScreenInput) => void) {
      // Only a sidebar supplies the current route. Without one, prefer Back
      // to covering a mounted editor with another copy of Factory.
      if (!disposed && !(sidebars ? active : screens)) openScreen({ screenId });
    },
    leave(draft: Draft, access: RoomAccess, snapshot: Snapshot) {
      clear();
      const { book } = snapshot;
      if (disposed || !draft.edited || !book || !matches(draft, access, snapshot)) return;
      slot = { draft, hostId: access.scope.hostId, accountId: access.scope.accountId, expires: Date.now() + lifetimeMs,
        revision: book.revision, lastRequest: book.events.at(-1)?.requestId };
      timer = setTimeout(clear, lifetimeMs);
    },
    // Called only on the new observeBook's first publication. It checks access
    // both before and after the read. A failed read consumes the slot too.
    take(access: RoomAccess, snapshot: Snapshot) {
      authorize(access);
      const saved = slot;
      clear();
      const { book } = snapshot;
      if (saved && Date.now() < saved.expires && book && book.revision >= saved.revision &&
          book.events[saved.revision - 1]?.requestId === saved.lastRequest && matches(saved.draft, access, snapshot)) {
        return refreshDraft(saved.draft, access, snapshot);
      }
    },
    authorize,
    clear,
    dispose() {
      disposed = true;
      clear();
    },
  };
}

export type FactoryLifetime = ReturnType<typeof factoryLifetime>;

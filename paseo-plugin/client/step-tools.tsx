import { useRpc } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { Goal, Task } from "../shared/goals.ts";
import { isReplyText, type ReplyResult } from "../shared/reply.ts";
import { checkReply } from "../shared/rpc.ts";
import { Action, useRoom } from "./room-context.tsx";
import type { Session } from "./sessions.ts";
import { brief, readReply } from "./side.ts";

// Scope changes unmount the reader. A timeout or edited input also retires the pending request.
function useRead<T>() {
  const [value, setValue] = useState<T>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const ticket = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function retire() {
    ticket.current++;
    clearTimeout(timer.current);
  }
  useLayoutEffect(() => retire, []);
  function clear(error = false) {
    retire();
    setPending(false);
    setFailed(error);
    setValue(undefined);
  }
  async function run(read: (active: () => boolean) => Promise<T | undefined>) {
    clear();
    const id = ticket.current;
    const active = () => id === ticket.current;
    setPending(true);
    timer.current = setTimeout(() => clear(true), 20000);
    const result = await read(active).catch(() => undefined);
    if (!active()) return;
    clear(!result);
    setValue(result);
  }
  return { value, pending, failed, run, clear };
}

export function GoalBrief({ goal, task }: { goal: Goal; task?: Task }) {
  const { s, book, readFresh, access, snapshot } = useRoom();
  const { value, pending, failed, run, clear } = useRead<{ revision: number; text: string }>();
  const changed = value && (value.revision !== book.revision || !!snapshot.warning);
  return <>
    <View style={[s.line, { flexWrap: "wrap" }]}>
      <Action icon="FileText" label={pending ? "Refreshing…" : "Refresh goal brief"} disabled={pending}
        press={() => run(async () => {
          const fresh = await readFresh();
          const text = brief(access.scope, fresh, goal.goalId, task?.taskId);
          if (text && fresh?.book && access.current()) return { text, revision: fresh.book.revision };
        })} />
      {value && !changed && <Action label="Hide" press={() => clear()} />}
    </View>
    {(changed || failed) && <Text style={s.caption}>No current brief. Refresh the brief to try again.</Text>}
    {value && !changed && <View style={[s.feature, { borderLeftColor: s.caption.color }]}>
      <Text style={s.caption}>Select and copy for a fresh agent. Nothing is sent or added to a draft.</Text>
      <Text selectable style={s.body}>{value.text}</Text>
    </View>}
  </>;
}

const errors = {
  stale: "Source changed. Refresh hosts and check again.",
  owner: "Owner unavailable. Refresh hosts and check the link.",
  denied: "Access changed. Refresh hosts.",
  invalid: "Check the link and expected reply.",
  limit: "Reply check exceeds the host limit.",
  unsettled: "No single final reply could be confirmed. The turn may be active, too long or contain several replies.",
  not_proposal: "No exact factory-step: <title> reply.",
  unavailable: "Could not read the final reply. Try again.",
};

export function FinalReply({ goal, task, row, source }: { goal: Goal; task: Task; row: Session; source: string }) {
  const { s, book, access, edit } = useRoom();
  const check = useRpc(checkReply);
  const [open, setOpen] = useState(false);
  const [expected, setExpected] = useState("");
  const { value, pending, failed, run, clear } = useRead<ReplyResult>();
  function read(mode: "compare" | "proposal") {
    const target = { ...access.scope, goalId: goal.goalId, taskId: task.taskId,
      expectedRevision: book.revision, owner: task.owner! };
    void run(active => readReply(access, mode === "compare" ? { ...target, mode, expectedText: expected } :
      { ...target, mode }, row, active, check));
  }
  return <>
    <View style={s.line}>
      <Action label={open ? "Close reply tools" : "Final reply"} icon="MessageSquare"
        press={() => { setOpen(!open); clear(); setExpected(""); }} />
    </View>
    {open && <View style={[s.feature, { borderLeftColor: s.caption.color }]}>
      <Text style={s.strong}>Exact final reply · {row.title}</Text>
      <Text style={s.caption}>Checks the linked session on demand. Whitespace counts. Not proof of delivery.</Text>
      <TextInput value={expected} onChangeText={value => { clear(); setExpected(value); }}
        accessibilityLabel="Expected final reply" multiline autoCorrect={false} autoCapitalize="none"
        placeholder="Expected final reply" placeholderTextColor={s.caption.color}
        style={[s.search, { minHeight: 88, flexBasis: "auto", flexGrow: 0, textAlignVertical: "top", paddingVertical: 10 }]} />
      {!!expected && !isReplyText(expected) && <Text style={s.caption}>Enter nonblank text up to 8,192 characters.</Text>}
      <View style={[s.line, { flexWrap: "wrap" }]}>
        <Action label={value?.ok && value.mode === "compare" ? "Recheck reply" : "Compare reply"}
          disabled={pending || !isReplyText(expected)} press={() => read("compare")} />
        {access.writable && <Action label="Preview step" disabled={pending} press={() => read("proposal")} />}
      </View>
      {access.writable && <Text style={s.caption}>Preview only accepts a final reply of factory-step: &lt;title&gt;.</Text>}
      {pending && <Text style={s.caption}>Checking session…</Text>}
      {(failed || (value && !value.ok)) && <Text style={s.body}>{value && !value.ok ? errors[value.code] : errors.unavailable}</Text>}
      {value?.ok && <>
        <Text style={s.strong}>{value.mode === "compare" ? value.match ? "Exact match" : "Does not match" :
          `Untrusted suggestion · ${value.title}`}</Text>
        <Text selectable style={s.caption}>Checked {new Date(value.checkedAt).toLocaleString()} · r{value.revision}
          {"\n"}{value.hostId} · {value.owner.workspaceId} · {value.owner.agentId}
          {"\n"}Turn {value.turnId} · {value.epoch} · seq {value.seqEnd}</Text>
        {value.mode === "proposal" && access.writable && <Action label="Edit as new step"
          press={() => edit("plan", goal, undefined, { title: value.title, prerequisite: task.taskId, source })} />}
      </>}
    </View>}
  </>;
}

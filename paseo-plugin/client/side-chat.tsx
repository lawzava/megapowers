import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useContext, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { Goal, Task } from "../shared/goals.ts";
import type { Styles } from "./factory.tsx";
import { RoomContext } from "./room-context.tsx";
import type { Session } from "./sessions.ts";
import { answer, ask, chatScope, sourceKey, topics, type Context } from "./side.ts";

type Props = { s: Styles; goal?: Goal; task?: Task; session?: Session; rows?: Session[];
  choose?(row: Session): void; incomplete?: boolean; toolbar?: ReactNode };

// Session evidence also works without goal access, including on a different host.
export function SideChat(props: Props) {
  const room = useContext(RoomContext);
  const { session } = props;
  const hostId = session?.serverId ?? room?.book.hostId ?? "";
  const book = room?.book.hostId === hostId ? room.book : undefined;
  const context = { hostId, goal: props.goal, task: props.task, session, labels: room?.labels,
    goals: book && room ? room.goals : [], rows: props.rows ?? room?.rows ?? [] };
  return <Questions key={chatScope(context, room?.access)} {...props} context={context} revision={book?.revision} />;
}

function Questions({ s, session, goal, task, choose, incomplete, context, revision, toolbar }: Props & {
  context: Context; revision?: number;
}) {
  const room = useContext(RoomContext);
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [turn, setTurn] = useState<ReturnType<typeof ask>>();
  const [expanded, setExpanded] = useState<string>();
  const result = turn && answer(turn, context);
  if (expanded && !result?.sources.some(source => sourceKey(source) === expanded)) setExpanded(undefined);
  if (turn?.key && !result?.focus?.key) {
    // Retire lost focus so a later poll cannot revive the private conversation.
    setTurn({ intent: "", issue: "missing" });
    setInput("");
    setExpanded(undefined);
  }
  const scope = result?.focus?.label ?? session?.title ?? task?.title ?? goal?.target ?? "Visible work";
  const answerNow = (value: string) => {
    setTurn(value.trim() ? ask(value, context, result?.focus) : undefined);
    setInput("");
    setExpanded(undefined);
  };
  const color = s.strong.color;
  const compact = toolbar && !room?.wide;
  function button(label: string, press: () => void, selected = false, disabled = false) {
    return <Pressable key={label} accessibilityRole="button" accessibilityLabel={label} onPress={press}
      disabled={disabled} accessibilityState={{ selected, disabled }}
      style={({ pressed }) => [s.button, s.line, (selected || pressed) && s.active, disabled && s.pressed]}>
      {label === "Side chat" && !compact && <Icon name="NotebookText" size={15} color={color} />}
      <Text style={label === "Side chat" || label === "Ask" ? s.strong : s.label}>
        {label === "Side chat" && compact ? <>Side chat{"\n"}<Text style={s.caption}>Records only</Text></>
          : label === "Side chat" ? "Side chat · Records only" : label}
      </Text>
    </Pressable>;
  }
  return <View style={open && [s.feature, { borderLeftColor: color }]}>
    <View style={[s.line, (open || !!compact) && { flexWrap: "wrap" }, !!toolbar && !open && { paddingVertical: 6 }]}>
      {!open && toolbar}
      {button(open ? "Close side chat" : "Side chat", () => { setOpen(!open); answerNow(""); })}
      {open && result?.focus && button("Reset focus", () => answerNow(""))}
    </View>
    {open && <>
      <Text style={s.label}>Focus: {scope}{revision !== undefined && ` · r${revision}`}</Text>
      <Text style={s.caption}>Private · Local records only. No AI or transcript. Nothing saved or sent.</Text>
      {session && revision === undefined && <Text style={s.caption}>Session status only. No goal records available here.</Text>}
      {(incomplete ?? room?.incomplete) && <Text style={s.caption}>Session coverage is incomplete.</Text>}
      <View style={s.line}>
        <TextInput value={input} onChangeText={setInput} accessibilityLabel="Ask side chat" maxLength={240}
          autoCorrect={false} placeholder="What changed?" placeholderTextColor={s.caption.color} style={s.search}
          onSubmitEditing={() => { if (input.trim()) answerNow(input); }} />
        {button("Ask", () => answerNow(input), false, !input.trim())}
      </View>
      {result && <>
        <Text accessibilityLiveRegion="polite" style={s.strong}>{result.summary}</Text>
        {result.sources.map(source => {
          const key = sourceKey(source);
          const here = source.session ? session?.key === source.session.key :
            source.goal?.goalId === goal?.goalId && source.task?.taskId === task?.taskId;
          function inspect() {
            if (here) setExpanded(expanded === key ? undefined : key);
            else if (source.session) (choose ?? room?.choose)?.(source.session);
            else room?.go(source.goal, source.task);
          }
          return <Pressable key={key} accessibilityRole="button" onPress={inspect}
            style={({ pressed }) => [s.row, s.line, pressed && s.active]}>
            <View style={s.fill}>
              <Text style={s.label}>{source.name}</Text>
              <Text style={s.body}>{source.detail}</Text>
              {here && expanded === key && <Text style={s.caption}>{source.full ?? (session ?
                `${session.project} · ${session.workspace} · ${session.provider}` :
                `Acceptance · ${goal?.acceptance}`)}</Text>}
            </View>
            <Icon name={here && expanded === key ? "ChevronDown" : "ChevronRight"} color={color} size={16} />
          </Pressable>;
        })}
      </>}
      <View style={[s.line, { gap: 2, flexWrap: "wrap" }]}>
        {Object.keys(topics).map(topic => button(topic, () => answerNow(topic), turn?.intent === topic.toLowerCase()))}
      </View>
    </>}
  </View>;
}

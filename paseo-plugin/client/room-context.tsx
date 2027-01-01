import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createContext, useContext } from "react";
import { Pressable, Text } from "react-native";
import type { Goal, GoalBook, GoalChange, GoalWrite, Task } from "../shared/goals.ts";
import type { DecisionIntent, RoomAccess, Snapshot } from "./book.ts";
import type { Styles } from "./factory.tsx";
import type { embeddedChats } from "./leader.ts";
import type { Session } from "./sessions.ts";

export type StepOrigin = { goalId?: string; taskId?: string };
export type Preparation = DecisionIntent & { ticket: ReturnType<ReturnType<typeof embeddedChats>["prepare"]> };
export type RoomProps = {
  s: Styles; theme: PluginTheme; wide: boolean; rows: Session[]; labels: Map<string, string>;
  incomplete: boolean; choose(row: Session, fromStep?: StepOrigin, itemKey?: string): void; refresh(): void;
};
export type Draft = {
  kind: GoalWrite["change"]["kind"]; revision: number; requestId: string; goalId?: string; taskId?: string;
  identity: string; edited?: boolean;
  sessionKey?: string;
  fields: {
    target: string; acceptance: string; title: string; dependsOn: string[]; owner?: Task["owner"];
    status: Task["status"]; artifact: string; reason: string; evidence: string;
    check?: "pass" | "fail"; review?: "accept" | "reject"; submitted?: boolean;
    search: string; ownerQuery: string; leaderKey?: string;
  };
  proposal?: { title: string; prerequisite: string; source: string };
};
type Actions = RoomProps & {
  access: RoomAccess; goals: Goal[]; book: GoalBook; snapshot: Snapshot;
  readFresh(): Promise<Snapshot | undefined>;
  go(goal?: Goal, task?: Task): void;
  edit(kind: GoalChange["kind"], goal?: Goal, task?: Task, proposal?: Draft["proposal"]): void;
  track?(row: Session): void;
};

export const RoomContext = createContext<Actions | null>(null);
export function useRoom() {
  return useContext(RoomContext)!;
}

export function Action({ label, press, primary, disabled, icon, selected }: {
  label: string; press(): void; primary?: boolean; disabled?: boolean; icon?: string; selected?: boolean;
}) {
  const { s, theme: { colors: c } } = useRoom();
  return <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled}
    accessibilityState={{ disabled, selected }} onPress={press}
    style={({ pressed }) => [s.button, s.line, { maxWidth: "100%", paddingHorizontal: 12 },
      (selected || pressed) && s.active, primary && s.primary, (disabled || pressed) && s.pressed]}>
    {icon && <Icon name={icon} size={16} color={primary ? c.accentForeground : c.foreground} />}
    <Text style={primary ? s.primaryText : s.strong}>{label}</Text>
  </Pressable>;
}

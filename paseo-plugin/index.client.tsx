import { getPaseoClient, useComposer, useComposers, useRpc, type PluginClientContext, type PluginComposerItemProps,
  type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Combobox, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { Factory } from "./client/factory.tsx";
import { composerGoals, embeddedChats, emptyPrompt } from "./client/leader.ts";
import { factoryLifetime, screenId } from "./client/lifetime.ts";
import { readGoals } from "./shared/rpc.ts";

// A usage update changes the handle, not the recipient. Keep the original
// model-bound insert command only within a keyed chat or native draft.
let nextPicker = 0;
function InsertGoal({ host, client, chats }: PluginComposerItemProps & {
  client: PluginClientContext; chats: ReturnType<typeof embeddedChats>;
}) {
  const composer = useComposer();
  const read = useRpc(readGoals);
  const candidate = useSyncExternalStore(chats.subscribe, () => chats.candidate(host.id));
  const [live] = useComposers({ agentId: candidate?.agentId ?? "" });
  const chat = chats.match(candidate, live, composer);
  const recipient = composer.context === "agent" ? chat ?? composer : composer.context;
  const enabled = emptyPrompt(composer);
  const picker = useMemo(() => {
    const lifetime = { key: ++nextPicker, active: false };
    const actions = composerGoals(host.id, getPaseoClient, read, composer,
      () => lifetime.active && (!chat || chats.current(client, chat)));
    return { lifetime, actions };
  }, [recipient, enabled, host.id, read]);
  useLayoutEffect(() => {
    picker.lifetime.active = true;
    return () => { picker.lifetime.active = false; };
  }, [picker]);
  if (composer.context === "new-workspace") return null;
  return <Combobox key={enabled ? picker.lifetime.key : "busy"} title="Insert goal" icon="Target"
    value={null} disabled={!enabled} {...picker.actions} />;
}

export default function contribute(client: PluginClientContext) {
  const lifetime = factoryLifetime();
  const chats = embeddedChats(client);
  function Sidebar({ currentScreen, openScreen }: PluginSidebarItemProps) {
    const current = currentScreen?.screenId ?? null;
    useLayoutEffect(() => {
      if (current !== screenId) chats.leave();
      return lifetime.sidebar(current);
    }, [current]);
    return <SidebarRow icon="Factory" label="Factory" active={current === screenId}
      onPress={() => lifetime.open(openScreen)} />;
  }
  const screen = client.addScreen({ id: screenId, title: "Factory",
    Component: props => <Factory {...props} lifetime={lifetime} chats={chats} /> });
  const sidebar = client.addSidebarHeaderItem({ id: "factory", title: "Factory", Component: Sidebar });
  const insert = client.addComposerItem({ id: "insert-goal",
    Component: props => <InsertGoal {...props} client={client} chats={chats} /> });
  const command = client.addCommandCenterItem({
    id: "open-factory", title: "Factory", icon: "Factory", context: "global",
    keywords: ["megapowers", "sessions", "agents", "questions", "permissions"],
    onSelect({ openScreen }) { lifetime.open(openScreen); },
  });
  return async () => {
    chats.clear();
    lifetime.dispose();
    await insert();
    await command();
    await sidebar();
    await screen();
  };
}

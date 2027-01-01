import type { PluginServerContext } from "@getpaseo/plugin/server";
import { goalControl } from "./server/control.ts";
import { checkReply, readGoals, writeGoals } from "./shared/rpc.ts";

export default function contribute(server: PluginServerContext) {
  const goals = goalControl(server);
  server.handle(readGoals, goals.read);
  server.handle(writeGoals, goals.write);
  server.handle(checkReply, goals.reply);
  return () => {};
}

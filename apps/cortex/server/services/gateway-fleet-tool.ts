/**
 * The posture-filtered `cortex` tool for autonomous (cron, Reflex-triggered) runs of fleet Bots.
 *
 * Chat attaches the `cortex` tool to an orchestrator's Home Chat; an autonomous run of the same Bot has no
 * chat, so without this it could not call `team.delegate`, `peer.send`, `peer.reply` or the `worker.*` ops.
 * The tool is attached when the Bot is an orchestrator or has configured peers, and it is filtered by the
 * run's resolved Tool Posture exactly like the chat tool (read-only runs advertise and may call read ops only).
 */
import type { DefinedTool } from "@reactive-agents/tools";
import { CORTEX_TOOL_NAME } from "../ops/types.js";
import {
  CORTEX_READ_ONLY_SYSTEM_LINE,
  CORTEX_SYSTEM_LINE,
  makeCortexChatTool,
} from "../ops/cortex-chat-tool.js";
import type { CortexOpDeps } from "../ops/types.js";
import { readStoredBotTeam } from "./fleet-team.js";
import type { ToolPosture } from "./tool-posture.js";

/** The `cortex` tool and the system lines that explain it, for one autonomous run. */
export interface GatewayFleetTool {
  readonly tool: DefinedTool;
  readonly systemLines: readonly string[];
}

/** Whether a stored Bot config is a fleet Bot: an orchestrator, or one with at least one configured peer. */
export function wantsFleetCortexTool(config: Readonly<Record<string, unknown>>): boolean {
  if (config.role === "orchestrator") return true;
  return (readStoredBotTeam(config)?.peers.length ?? 0) > 0;
}

/**
 * Build the fleet `cortex` tool for an autonomous run, or `undefined` for a plain Bot, or when Cortex's
 * op deps are not attached yet.
 */
export function buildGatewayFleetTool(
  deps: CortexOpDeps | undefined,
  botId: string,
  config: Readonly<Record<string, unknown>>,
  posture: ToolPosture,
): GatewayFleetTool | undefined {
  if (!deps || !wantsFleetCortexTool(config)) return undefined;
  return {
    tool: makeCortexChatTool({ ...deps, callerBotId: botId }, { posture }),
    systemLines: [posture === "read-only" ? CORTEX_READ_ONLY_SYSTEM_LINE : CORTEX_SYSTEM_LINE],
  };
}

/** `tools` allowlist plus the `cortex` tool name; an unset allowlist stays unset (everything is allowed). */
export function withCortexToolName(tools: string[] | undefined): string[] | undefined {
  if (tools === undefined || tools.includes(CORTEX_TOOL_NAME)) return tools;
  return [...tools, CORTEX_TOOL_NAME];
}

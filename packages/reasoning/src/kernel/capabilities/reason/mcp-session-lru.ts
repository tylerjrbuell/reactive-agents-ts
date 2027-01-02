/**
 * mcp-session-lru.ts — Turn-0 idle-turn LRU eviction for hydrated MCP servers
 * in multi-turn sessions.
 *
 * When a multi-turn session connects MCP servers in earlier turns, those
 * servers stay connected in `ToolService`. Without LRU eviction, Turn 0 of
 * every subsequent turn dumps all previously-connected MCP servers into the
 * think surface even when they have been idle for > 3 turns and the current
 * task does not reference them.
 *
 * Evicted servers remain in `liveCatalog` so they stay 1-hop reachable via
 * `discover-tools`, `load_mcp_server`, or a direct call by name.
 */
import type { ToolSchema } from "../attend/tool-formatting.js";
import type { KernelMessage } from "../../state/kernel-message.js";
import type { ReasoningStep } from "../../../types/index.js";
import { mcpServerOf } from "./attached-mcp-ranking.js";
import { toolsNamedInTask } from "./named-tools.js";

/** Number of recent prior turns that keep a connected MCP server hydrated on Turn 0. */
export const MCP_IDLE_LRU_TURNS = 3;

/** Withheld reason recorded when a hydrated MCP server is evicted by the session LRU. */
export const MCP_IDLE_LRU_HIDDEN_REASON =
  "hidden: idle MCP server evicted by session LRU (discoverable via discover-tools)";

function extractServerFromLoadArgs(args: unknown): string | undefined {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  const rec = args as Record<string, unknown>;
  const raw = rec["server"] ?? rec["name"] ?? rec["serverName"];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function recordServersFromMessage(msg: KernelMessage, target: Set<string>): void {
  if (msg.role === "assistant" && msg.toolCalls !== undefined) {
    for (const tc of msg.toolCalls) {
      const server = mcpServerOf(tc.name);
      if (server !== undefined) {
        target.add(server);
      } else if (tc.name === "load_mcp_server") {
        const loaded = extractServerFromLoadArgs(tc.arguments);
        if (loaded !== undefined) target.add(loaded);
      }
    }
  } else if (msg.role === "tool_result") {
    const server = mcpServerOf(msg.toolName);
    if (server !== undefined) target.add(server);
  }
}

function recordServersFromSteps(steps: readonly ReasoningStep[], target: Set<string>): void {
  for (const step of steps) {
    if (step.type === "action") {
      const tc = step.metadata?.toolCall as { name?: string; arguments?: unknown } | undefined;
      if (tc?.name !== undefined) {
        const server = mcpServerOf(tc.name);
        if (server !== undefined) {
          target.add(server);
        } else if (tc.name === "load_mcp_server") {
          const loaded = extractServerFromLoadArgs(tc.arguments);
          if (loaded !== undefined) target.add(loaded);
        }
      }
    } else if (step.type === "observation") {
      const toolName = step.metadata?.observationResult?.toolName;
      if (typeof toolName === "string") {
        const server = mcpServerOf(toolName);
        if (server !== undefined) target.add(server);
      }
    }
  }
}

/**
 * Segment `messages` into prior session turns and return the turn count plus
 * the set of MCP server names used within the last `maxIdleTurns` turns.
 */
export function recentSessionMcpActivity(
  messages: readonly KernelMessage[],
  steps: readonly ReasoningStep[],
  toolsUsed: ReadonlySet<string>,
  maxIdleTurns = MCP_IDLE_LRU_TURNS,
): { readonly priorTurnCount: number; readonly recentServers: ReadonlySet<string> } {
  const hasPriorHistory = messages.some(
    (m) => m.sessionTurn === true || m.role === "assistant" || m.role === "tool_result",
  );
  if (!hasPriorHistory) {
    return { priorTurnCount: 0, recentServers: new Set<string>() };
  }

  const turns: Set<string>[] = [];
  for (const msg of messages) {
    if (msg.role === "user" && msg.steeringId === undefined && msg.durableReport !== true) {
      turns.push(new Set<string>());
      continue;
    }
    if (turns.length === 0) turns.push(new Set<string>());
    recordServersFromMessage(msg, turns[turns.length - 1]!);
  }

  const recentServers = new Set<string>();
  const windowStart = Math.max(0, turns.length - Math.max(1, maxIdleTurns));
  for (let i = windowStart; i < turns.length; i++) {
    for (const s of turns[i]!) recentServers.add(s);
  }
  recordServersFromSteps(steps, recentServers);
  for (const name of toolsUsed) {
    const server = mcpServerOf(name);
    if (server !== undefined) recentServers.add(server);
  }

  return { priorTurnCount: turns.length, recentServers };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when `task` explicitly references the MCP server name or any of its tools. */
export function isMcpServerReferencedInTask(
  server: string,
  serverTools: readonly ToolSchema[],
  task: string,
): boolean {
  const trimmed = task.trim();
  if (trimmed.length === 0) return false;
  const normalized = server.replace(/[-_]+/g, "[-_\\s]+");
  const serverRe = new RegExp(`(?:^|[^a-z0-9])${normalized}(?:$|[^a-z0-9])`, "i");
  if (serverRe.test(trimmed)) return true;
  if (server.includes("-") || server.includes("_")) {
    const literalRe = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(server)}(?:$|[^a-z0-9])`, "i");
    if (literalRe.test(trimmed)) return true;
  }
  return toolsNamedInTask(trimmed, serverTools).length > 0;
}

/** Parameters for {@link filterHydratedMcpBySessionLru}. */
export interface FilterHydratedMcpBySessionLruParams {
  readonly hydrated: readonly ToolSchema[];
  readonly task: string;
  readonly messages: readonly KernelMessage[];
  readonly steps: readonly ReasoningStep[];
  readonly iteration: number;
  readonly midRunMcp: boolean;
  readonly toolsUsed: ReadonlySet<string>;
  readonly requiredTools?: readonly string[];
  readonly relevantTools?: readonly string[];
  readonly focusedTools?: readonly string[];
  readonly maxIdleTurns?: number;
}

/**
 * Partition Turn-0 `hydrated` MCP tools into `{ kept, evicted }` using the
 * multi-turn session LRU (keep if used within the last 3 turns, referenced in
 * the task, or explicitly required/relevant/focused).
 */
export function filterHydratedMcpBySessionLru(
  params: FilterHydratedMcpBySessionLruParams,
): { readonly kept: readonly ToolSchema[]; readonly evicted: readonly ToolSchema[] } {
  const { hydrated, task, messages, steps, iteration, midRunMcp, toolsUsed } = params;
  if (hydrated.length === 0 || midRunMcp || iteration > 0) {
    return { kept: hydrated, evicted: [] };
  }

  const { priorTurnCount, recentServers } = recentSessionMcpActivity(
    messages,
    steps,
    toolsUsed,
    params.maxIdleTurns ?? MCP_IDLE_LRU_TURNS,
  );
  if (priorTurnCount === 0) {
    return { kept: hydrated, evicted: [] };
  }

  const pinnedNames = new Set<string>([
    ...(params.requiredTools ?? []),
    ...(params.relevantTools ?? []),
    ...(params.focusedTools ?? []),
  ]);

  const byServer = new Map<string, ToolSchema[]>();
  for (const ts of hydrated) {
    const server = mcpServerOf(ts.name);
    if (server === undefined) continue;
    let list = byServer.get(server);
    if (list === undefined) {
      list = [];
      byServer.set(server, list);
    }
    list.push(ts);
  }

  const activeServers = new Set<string>(recentServers);
  for (const [server, tools] of byServer) {
    if (activeServers.has(server)) continue;
    if (
      tools.some((t) => pinnedNames.has(t.name)) ||
      isMcpServerReferencedInTask(server, tools, task)
    ) {
      activeServers.add(server);
    }
  }

  const kept: ToolSchema[] = [];
  const evicted: ToolSchema[] = [];
  for (const ts of hydrated) {
    const server = mcpServerOf(ts.name);
    if (server === undefined || activeServers.has(server)) {
      kept.push(ts);
    } else {
      evicted.push(ts);
    }
  }
  return { kept, evicted };
}

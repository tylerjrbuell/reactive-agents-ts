/**
 * Custom toolset expansion: the one place a Cortex-only toolset name becomes real tools.
 *
 * A custom toolset (`cortex_toolsets`) is selected by name wherever a toolset is chosen, so an
 * agent config, chat session or saved prompt stores the NAME and edits to the toolset apply to
 * every agent that uses it. The framework knows nothing of these names, so they are expanded
 * before it sees the selection:
 * - tool names: {@link expandToolsetNames}, called by `mergeCortexUiToolNames`, the funnel every
 *   build path (chat, desk runs, gateway, channels), the approval pre-check and "Export as code"
 *   read the pick through;
 * - MCP servers: {@link customToolsetMcp}, called by `cortexParamsToAgentConfig`. A toolset may name
 *   individual MCP tools (`server/tool`): the server connects, and those names in `allowedTools`
 *   make the runtime expose only them (`mcp-allowlist.ts`); no Cortex-side tool filter exists.
 *
 * Expansion is one pass (toolsets do not nest) and idempotent. A name that is not a custom toolset
 * passes through unchanged, so the framework reports an unknown name instead of Cortex dropping it.
 * The database is registered once at server start ({@link useToolsetDatabase}); with none
 * registered (tests, export tools) nothing expands.
 */
import type { MCPServerConfig } from "@reactive-agents/runtime";
import { getEnabledMcpConfigsByIds, listMcpServerInfos } from "../db/mcp-queries.js";
import { mcpSelectionOf } from "./mcp-selection.js";
import { listToolsets, type CortexDb } from "../db/toolset-queries.js";

/** What expansion needs of one custom toolset. */
export interface ToolsetDefinition {
  readonly tools: readonly string[];
  readonly mcpServerIds: readonly string[];
}

/**
 * Expand every custom toolset name in `names` into its members, in first-seen order, deduped.
 * Pure: `defs` maps toolset name to its definition.
 */
export function expandCustomToolsets(
  names: readonly string[],
  defs: ReadonlyMap<string, ToolsetDefinition>,
): { tools: string[]; mcpServerIds: string[] } {
  const tools = new Set<string>();
  const mcpServerIds = new Set<string>();
  for (const name of names) {
    const def = defs.get(name);
    if (!def) {
      tools.add(name);
      continue;
    }
    for (const t of def.tools) tools.add(t);
    for (const id of def.mcpServerIds) mcpServerIds.add(id);
  }
  return { tools: [...tools], mcpServerIds: [...mcpServerIds] };
}

let source: CortexDb | null = null;

/** Register the database custom toolsets are read from (`null` unregisters). Called once at server start. */
export function useToolsetDatabase(db: CortexDb | null): void {
  source = db;
}

const definitions = (): ReadonlyMap<string, ToolsetDefinition> =>
  source === null ? new Map() : new Map(listToolsets(source).map((r) => [r.name, r] as const));

/** `names` with every custom toolset replaced by its tools. */
export function expandToolsetNames(names: readonly string[]): string[] {
  const defs = definitions();
  return defs.size === 0 ? [...names] : expandCustomToolsets(names, defs).tools;
}

/** A server a toolset selects that an agent cannot start now (switched off), with the tools of it the toolset names. */
export interface UnavailableMcpServer {
  readonly serverId: string;
  readonly name: string;
  readonly tools: readonly string[];
}

/**
 * The MCP servers the custom toolsets named in `names` bring: enabled server configs to connect
 * (callers dedupe against their own) and the switched-off servers left out. A server is selected by
 * id (`mcpServerIds`) or by a `server/tool` member (`mcpSelectionOf`), so a granular toolset
 * connects its server even when the id was not listed. This decides which servers start; WHICH of
 * their tools the agent sees is the runtime's allow-list rule over the `server/tool` names that
 * `expandToolsetNames` puts in `allowedTools` (no tool of a server named = all of it).
 */
export function customToolsetMcp(names: readonly string[]): { configs: MCPServerConfig[]; unavailable: UnavailableMcpServer[] } {
  const defs = definitions();
  const picked = names.filter((n) => defs.has(n));
  if (source === null || picked.length === 0) return { configs: [], unavailable: [] };
  const { tools, mcpServerIds } = expandCustomToolsets(picked, defs);
  const { servers } = mcpSelectionOf(tools, mcpServerIds, listMcpServerInfos(source));
  const enabled = servers.filter((s) => s.enabled).map((s) => s.serverId);
  return {
    configs: enabled.length === 0 ? [] : getEnabledMcpConfigsByIds(source, enabled),
    unavailable: servers.filter((s) => !s.enabled).map((s) => ({ serverId: s.serverId, name: s.name, tools: s.tools })),
  };
}

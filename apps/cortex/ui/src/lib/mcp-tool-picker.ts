/**
 * Pure rules for the shared MCP tool picker (`McpToolPicker.svelte`): rows, the count and bulk
 * select over the tools in view. Selection is written exactly as `tool-selection.ts` writes it
 * (server attached + `server/tool` names = just those; attached with none named = every tool), so a
 * toolset, a prompt, the Builder and the chat all read one model and no config field is added.
 */
import type { AttachServer } from "./mcp-attach.js";
import { bareToolName, filterServerTools, isReadOnlyTool } from "./mcp-servers-view.js";
import { mcpAvailableCount, mcpToolAvailable, type McpSelectionCfg } from "./tool-selection.js";

/** One tool row in the picker. */
export interface PickerRow {
  readonly toolName: string;
  readonly bare: string;
  readonly description: string;
  readonly on: boolean;
  /** The server's `readOnly` option covers it. */
  readonly readOnly: boolean;
}

const serverOf = (srv: AttachServer) => ({ serverId: srv.serverId, tools: srv.tools.map((t) => t.toolName) });

/** The rows for `srv` whose name or description match `query` (all of them when empty). */
export function pickerRows(cfg: McpSelectionCfg, srv: AttachServer, query: string): PickerRow[] {
  const config = srv.config ?? {};
  const kept = filterServerTools(srv.tools.map((t) => ({ toolName: t.toolName, ...(t.description !== undefined ? { description: t.description } : {}) })), config, srv.name, "all", query);
  const server = serverOf(srv);
  return kept.map((t) => ({
    toolName: t.toolName,
    bare: bareToolName(srv.name, t.toolName),
    description: t.description ?? "",
    on: mcpToolAvailable(cfg, server, t.toolName),
    readOnly: isReadOnlyTool(config, srv.name, t.toolName),
  }));
}

/** "3 of 77": tools of `srv` available under `cfg`, of all it lists. */
export function pickerCount(cfg: McpSelectionCfg, srv: AttachServer): string {
  return `${mcpAvailableCount(cfg, serverOf(srv))} of ${srv.tools.length}`;
}

/**
 * Select (`on`) or clear the tools in `view` (a search result, or all of them) for one server.
 * Result fields are `tools` and `mcpServerIds` only. Every tool selected collapses to a whole-server
 * attach; none detaches the server (an empty list would mean "every tool").
 */
export function setToolsSelected(
  cfg: McpSelectionCfg,
  server: { serverId: string; tools: readonly string[] },
  view: readonly string[],
  on: boolean,
): { tools: string[]; mcpServerIds: string[] } {
  const current = server.tools.filter((t) => mcpToolAvailable(cfg, server, t));
  const target = on ? server.tools.filter((t) => current.includes(t) || view.includes(t)) : current.filter((t) => !view.includes(t));
  const others = cfg.tools.filter((t) => !server.tools.includes(t));
  const ids = cfg.mcpServerIds.filter((id) => id !== server.serverId);
  if (target.length === 0) return { tools: others, mcpServerIds: ids };
  const attached = cfg.mcpServerIds.includes(server.serverId) ? [...cfg.mcpServerIds] : [...cfg.mcpServerIds, server.serverId];
  return target.length === server.tools.length ? { tools: others, mcpServerIds: attached } : { tools: [...others, ...target], mcpServerIds: attached };
}

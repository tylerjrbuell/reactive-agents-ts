/**
 * Pure helper resolving the live set of currently connected MCP server names
 * for a chat session so `cortex(op="mcp.list")` stays truthful immediately
 * after `load_mcp_server` connects a server live.
 */
import { listMcpServers } from "../db/mcp-queries.js";
import type { LazyMcpLiveStatus, McpLazyTurnState } from "./mcp-lazy-loader.js";

type McpDb = Parameters<typeof listMcpServers>[0];

/**
 * Resolve the live set of currently connected MCP server names for a session
 * (explicitly attached `mcpServerIds`, live-hydrated `mountedServerIds` /
 * `connectedServerNames`, `McpLazyTurnState` loaded IDs, and any extra names).
 */
export function resolveConnectedMcpServerNames(params: {
  readonly db: McpDb;
  readonly sessionId?: string | undefined;
  readonly state?: McpLazyTurnState | undefined;
  readonly configuredServerIds?: readonly string[] | undefined;
  readonly liveStatus?: LazyMcpLiveStatus | undefined;
  readonly extraConnectedNames?: ReadonlySet<string> | undefined;
}): ReadonlySet<string> {
  const names = new Set<string>();
  if (params.extraConnectedNames) {
    for (const n of params.extraConnectedNames) names.add(n);
  }
  if (params.liveStatus?.connectedServerNames) {
    for (const n of params.liveStatus.connectedServerNames) names.add(n);
  }
  const connectedIds = new Set<string>();
  if (params.configuredServerIds) {
    for (const id of params.configuredServerIds) connectedIds.add(id);
  }
  if (params.liveStatus?.mountedServerIds) {
    for (const id of params.liveStatus.mountedServerIds) connectedIds.add(id);
  }
  if (params.state && params.sessionId) {
    for (const id of params.state.loadedIds(params.sessionId, params.db)) {
      connectedIds.add(id);
    }
  }
  if (connectedIds.size > 0) {
    for (const row of listMcpServers(params.db)) {
      if (connectedIds.has(row.server_id)) {
        names.add(row.name);
      }
    }
  }
  return names;
}

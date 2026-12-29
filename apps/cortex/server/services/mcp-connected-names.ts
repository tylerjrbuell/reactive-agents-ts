/**
 * Pure helper resolving the live set of currently connected MCP server names
 * for a chat session so `cortex(op="mcp.list")` stays truthful immediately
 * after `load_mcp_server` connects, evicts, or disconnects a server live.
 */
import { listMcpServers } from "../db/mcp-queries.js";
import type { LazyMcpLiveStatus, McpLazyTurnState } from "./mcp-lazy-loader.js";

type McpDb = Parameters<typeof listMcpServers>[0];

/**
 * Resolve the live set of currently connected MCP server names for a session.
 *
 * Once the session's `ToolService` runtime is bound (`liveStatus.isCanonicalSynced?.() === true`),
 * returns the canonical connected server set synced from `ToolService.listMCPServers()` directly.
 * Before bind (or when no `liveStatus` is attached), falls back to the session's configured and
 * restored server IDs resolved through the DB catalog.
 */
export function resolveConnectedMcpServerNames(params: {
  readonly db: McpDb;
  readonly sessionId?: string | undefined;
  readonly state?: McpLazyTurnState | undefined;
  readonly configuredServerIds?: readonly string[] | undefined;
  readonly liveStatus?: LazyMcpLiveStatus | undefined;
}): ReadonlySet<string> {
  if (params.liveStatus?.isCanonicalSynced?.() === true) {
    return new Set(params.liveStatus.connectedServerNames ?? []);
  }
  const preBindIds = new Set<string>(params.configuredServerIds ?? []);
  if (params.state && params.sessionId) {
    for (const id of params.state.loadedIds(params.sessionId, params.db)) {
      preBindIds.add(id);
    }
  }
  if (preBindIds.size === 0) return new Set<string>();
  const names = new Set<string>();
  for (const row of listMcpServers(params.db)) {
    if (preBindIds.has(row.server_id)) {
      names.add(row.name);
    }
  }
  return names;
}

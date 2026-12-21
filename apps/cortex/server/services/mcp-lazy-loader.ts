/**
 * Lightweight MCP server catalog and on-demand session loader for Cortex's
 * `auto` and `read-only` tool postures.
 *
 * Instead of eagerly resolving and connecting every enabled MCP server at agent
 * build time (which dumps dozens/hundreds of tool schemas and spawns idle MCP
 * processes), `auto`/`read-only` sessions expose a compact server catalog
 * (name + cached tool count) and a single `load_mcp_server` tool. Only a server
 * explicitly requested via `load_mcp_server` (or explicitly listed in
 * `agentConfig.mcpServerIds`) is connected for that session.
 */
import { Schema } from "effect";
import {
  defineTool,
  type AvailableLazyServer,
  type DefinedTool,
} from "@reactive-agents/tools";
import { getChatTurns, type ChatTurnRow } from "../db/chat-queries.js";
import {
  listCachedToolsForServer,
  listCachedToolsForServers,
  listMcpServers,
  parseMcpConfig,
  type McpServerRow,
} from "../db/mcp-queries.js";

type LazyMcpDb = Parameters<typeof getChatTurns>[0];

/** Tool name used in `auto` / `read-only` chat sessions to connect one MCP server on demand. */
export const LOAD_MCP_SERVER_TOOL_NAME = "load_mcp_server";

/** Lightweight catalog row for one registered MCP server (no connection, no full schemas). */
export interface McpServerCatalogEntry {
  readonly serverId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly toolCount: number;
  readonly description: string;
  readonly lastStatus: string | null;
}

/** Compact summary of currently connected/active MCP servers and tools. */
export interface ConnectedMcpSummary {
  readonly servers: number;
  readonly tools: number;
}

/**
 * Build a lightweight catalog of saved MCP servers and their cached tool counts.
 * Never opens an MCP connection or deserializes input JSON Schemas.
 */
export function buildMcpServerCatalog(db: LazyMcpDb): McpServerCatalogEntry[] {
  const servers = listMcpServers(db);
  if (servers.length === 0) return [];
  const cached = listCachedToolsForServers(
    db,
    servers.map((s) => s.server_id),
  );
  const counts = new Map<string, number>();
  for (const row of cached) {
    counts.set(row.server_id, (counts.get(row.server_id) ?? 0) + 1);
  }
  return servers.map((s) => {
    const toolCount = counts.get(s.server_id) ?? 0;
    return {
      serverId: s.server_id,
      name: s.name,
      enabled: s.enabled !== 0,
      toolCount,
      description: `${s.name} MCP server (${toolCount} cached ${toolCount === 1 ? "tool" : "tools"})`,
      lastStatus: s.last_status,
    };
  });
}

/**
 * Return unloaded enabled MCP servers in the {@link AvailableLazyServer} shape
 * for `discover-tools` hints. Disabled servers and servers whose IDs appear in
 * `loadedServerIds` are excluded so the hint never points at a connected or
 * disabled server.
 */
export function availableLazyServers(
  db: LazyMcpDb,
  loadedServerIds: ReadonlySet<string> = new Set(),
): ReadonlyArray<AvailableLazyServer> {
  return buildMcpServerCatalog(db)
    .filter((s) => s.enabled && !loadedServerIds.has(s.serverId))
    .map((s) => ({
      name: s.name,
      toolCount: s.toolCount,
      loadToolName: LOAD_MCP_SERVER_TOOL_NAME,
      loadToolParam: "server",
    }));
}

/**
 * Format a compact system-prompt line listing enabled MCP servers not yet
 * connected for this session. Returns `undefined` when none remain unloaded.
 */
export function formatMcpCatalogSystemLine(
  db: LazyMcpDb,
  loadedServerIds: ReadonlySet<string> = new Set(),
): string | undefined {
  const available = buildMcpServerCatalog(db).filter(
    (s) => s.enabled && !loadedServerIds.has(s.serverId),
  );
  if (available.length === 0) return undefined;
  const list = available.map((s) => `${s.name} (${s.toolCount} tools)`).join(", ");
  return (
    `Available MCP servers (lazy — not connected yet): ${list}. ` +
    `Call ${LOAD_MCP_SERVER_TOOL_NAME} with the server name only when the task needs tools from that server; newly loaded servers become available on the next turn.`
  );
}

/** Resolve any registered MCP server (enabled or disabled) by `server_id` or case-insensitive `name`. */
function findRegisteredMcpServer(db: LazyMcpDb, ref: string): McpServerRow | null {
  const needle = ref.trim();
  if (!needle) return null;
  const lower = needle.toLowerCase();
  return (
    listMcpServers(db).find(
      (s) => s.server_id === needle || s.name.toLowerCase() === lower,
    ) ?? null
  );
}

const AUTH_ERROR_RE = /\b(401|403|unauthorized|unauthenticated|oauth|sign[- ]?in|auth(?:entication)?\s+required)\b/i;

function transportOf(row: McpServerRow): string | undefined {
  try {
    const cfg = parseMcpConfig(row);
    return typeof cfg.transport === "string" ? cfg.transport : undefined;
  } catch {
    return undefined;
  }
}

/** Build the flat `load_mcp_server` tool for on-demand MCP connection in `auto`/`read-only` sessions. */
export function makeLoadMcpServerTool(params: {
  readonly db: LazyMcpDb;
  readonly loadedServerIds?: ReadonlySet<string> | undefined;
  readonly onLoad: (serverId: string) => boolean | void;
}): DefinedTool {
  return defineTool({
    name: LOAD_MCP_SERVER_TOOL_NAME,
    description:
      "Connect one registered MCP server on demand for this chat session and return its compact tool list (names and short descriptions). Newly loaded servers become available on the next turn. Pass the server name or id.",
    input: Schema.Struct({
      server: Schema.String.annotations({
        description: "Name or server_id of the registered MCP server to connect.",
      }),
    }),
    riskLevel: "low",
    requiresApproval: false,
    handler: async (args) => {
      const row = findRegisteredMcpServer(params.db, args.server);
      if (!row) {
        return JSON.stringify({
          loaded: false,
          offer: true,
          name: args.server.trim() || args.server,
          status: "not-connected",
          toolCount: 0,
          error: `MCP server "${args.server}" was not found or is disabled.`,
        });
      }
      if (row.enabled === 0) {
        const cached = listCachedToolsForServer(params.db, row.server_id);
        const transport = transportOf(row);
        const needsSignIn = row.last_status === "error" && typeof row.last_error === "string" && AUTH_ERROR_RE.test(row.last_error);
        return JSON.stringify({
          loaded: false,
          offer: true,
          serverId: row.server_id,
          name: row.name,
          ...(transport ? { transport } : {}),
          status: needsSignIn ? "needs-sign-in" : "disabled",
          toolCount: cached.length,
          error: `MCP server "${row.name}" is disabled. Enable and connect it to use its tools.`,
        });
      }
      const alreadyConnected = params.loadedServerIds?.has(row.server_id) === true;
      const loadResult = alreadyConnected ? false : params.onLoad(row.server_id);
      const cached = listCachedToolsForServer(params.db, row.server_id);
      if (alreadyConnected || loadResult === false) {
        return JSON.stringify({
          loaded: true,
          alreadyLoaded: true,
          serverId: row.server_id,
          name: row.name,
          toolCount: cached.length,
          message: `MCP server "${row.name}" is already loaded for this session (${cached.length} cached ${cached.length === 1 ? "tool" : "tools"}). Do not call ${LOAD_MCP_SERVER_TOOL_NAME} again; use discover-tools to find its tools.`,
        });
      }
      return JSON.stringify({
        loaded: true,
        serverId: row.server_id,
        name: row.name,
        toolCount: cached.length,
        message: `MCP server "${row.name}" scheduled to load for the next turn (${cached.length} cached ${cached.length === 1 ? "tool" : "tools"}).`,
        tools: cached.map((t) => ({
          name: t.tool_name,
          description: t.description ?? "",
        })),
      });
    },
  });
}

/**
 * Inspect persisted turns for MCP servers that were already pulled or used by
 * this session (so loaded servers survive server restarts without re-eager-loading
 * every sibling server).
 */
export function persistedLoadedMcpServerIds(
  turns: readonly ChatTurnRow[],
  db: LazyMcpDb,
): string[] {
  const enabled = listMcpServers(db).filter((s) => s.enabled !== 0);
  if (enabled.length === 0 || turns.length === 0) return [];
  const byName = new Map(enabled.map((s) => [s.name.toLowerCase(), s.server_id]));
  const byId = new Set(enabled.map((s) => s.server_id));
  const matched = new Set<string>();

  const recordToolName = (toolName: string): void => {
    const slash = toolName.indexOf("/");
    if (slash > 0) {
      const sid = byName.get(toolName.slice(0, slash).toLowerCase());
      if (sid) matched.add(sid);
    }
  };

  for (const turn of turns) {
    if (turn.toolsUsed) {
      for (const name of turn.toolsUsed) recordToolName(name);
    }
    const calls = turn.trace?.toolCalls;
    if (calls) {
      for (const call of calls) {
        recordToolName(call.name);
        if (call.name === LOAD_MCP_SERVER_TOOL_NAME && call.args && typeof call.args === "object") {
          const ref = (call.args as { server?: unknown }).server;
          if (typeof ref === "string") {
            const trimmed = ref.trim();
            if (byId.has(trimmed)) matched.add(trimmed);
            const sid = byName.get(trimmed.toLowerCase());
            if (sid) matched.add(sid);
          }
        }
      }
    }
  }
  return [...matched];
}

/**
 * Tracks per-session on-demand loaded MCP server IDs in memory and rehydrates
 * from persisted session turns after a restart.
 */
export class McpLazyTurnState {
  private readonly loaded = new Map<string, Set<string>>();
  private readonly hydrated = new Set<string>();

  /** Return all loaded MCP server IDs for `sessionId`, rehydrating once when `db` is supplied. */
  loadedIds(sessionId: string, db?: LazyMcpDb): string[] {
    if (db && !this.hydrated.has(sessionId)) {
      this.hydrated.add(sessionId);
      const restored = persistedLoadedMcpServerIds(getChatTurns(db, sessionId), db);
      if (restored.length > 0) {
        const set = this.loaded.get(sessionId) ?? new Set<string>();
        for (const id of restored) set.add(id);
        this.loaded.set(sessionId, set);
      }
    }
    return [...(this.loaded.get(sessionId) ?? [])];
  }

  /** Record that `serverId` was explicitly requested/loaded for `sessionId`. */
  load(sessionId: string, serverId: string): boolean {
    const set = this.loaded.get(sessionId) ?? new Set<string>();
    const isNew = !set.has(serverId);
    set.add(serverId);
    this.loaded.set(sessionId, set);
    return isNew;
  }

  /** Clear in-memory state for a session. */
  forget(sessionId: string): void {
    this.loaded.delete(sessionId);
    this.hydrated.delete(sessionId);
  }

  /** Count unique MCP servers and cached tools currently loaded across active sessions. */
  connectedSummary(db: LazyMcpDb): ConnectedMcpSummary {
    const ids = new Set<string>();
    for (const set of this.loaded.values()) {
      for (const id of set) ids.add(id);
    }
    if (ids.size === 0) return { servers: 0, tools: 0 };
    const cached = listCachedToolsForServers(db, [...ids]);
    return { servers: ids.size, tools: cached.length };
  }
}

/**
 * Compose the `load_mcp_server` tool and compact unloaded-server prompt hint
 * for `auto`/`read-only` sessions when enabled MCP servers exist.
 */
export function composeLazyMcpExtensions(params: {
  readonly sessionId: string;
  readonly db: LazyMcpDb;
  readonly state: McpLazyTurnState;
  readonly posture: "auto" | "read-only" | "explicit";
  readonly connectedServerIds?: ReadonlySet<string> | readonly string[] | undefined;
  readonly onLoaded?: (() => void) | undefined;
}): { readonly extraTools: readonly DefinedTool[]; readonly systemLines: readonly string[] } {
  if (params.posture === "explicit") return { extraTools: [], systemLines: [] };
  const loadedSet = new Set<string>([
    ...params.state.loadedIds(params.sessionId, params.db),
    ...(params.connectedServerIds ?? []),
  ]);
  const systemLine = formatMcpCatalogSystemLine(params.db, loadedSet);
  const enabledCount = buildMcpServerCatalog(params.db).filter((s) => s.enabled).length;
  if (enabledCount === 0) return { extraTools: [], systemLines: [] };
  return {
    extraTools: [
      makeLoadMcpServerTool({
        db: params.db,
        loadedServerIds: loadedSet,
        onLoad: (serverId) => {
          const isNew = params.state.load(params.sessionId, serverId);
          if (isNew) {
            params.onLoaded?.();
          }
          return isNew;
        },
      }),
    ],
    systemLines: systemLine ? [systemLine] : [],
  };
}

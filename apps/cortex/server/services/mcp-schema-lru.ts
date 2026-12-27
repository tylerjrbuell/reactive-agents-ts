/**
 * Idle MCP schema LRU eviction for Cortex chat sessions (Wave B2 — Item 342).
 *
 * Tracks per-session turn usage of hydrated MCP servers and evicts servers that
 * have been unused for `maxIdleTurns` consecutive turns so `toolsShipped` stays
 * lean on local 32K context windows. Evicted servers are unregistered from
 * `ToolService`, disconnected, and re-registered via `registerLazyMCPServer` so
 * a future cold `<server>/<tool>` call reloads them in 1 hop.
 */
import { Effect } from "effect";
import { ToolService } from "@reactive-agents/tools";
import { getMcpServer, listMcpServers, parseMcpConfig } from "../db/mcp-queries.js";
import { toMcpConnectConfig } from "./mcp-connect-config.js";
import type { McpLazyTurnState } from "./mcp-lazy-loader.js";
import type { CortexDb } from "../db/toolset-queries.js";

/** Default idle turns before a hydrated (non-pinned) MCP server's schemas are evicted. */
export const DEFAULT_IDLE_MCP_EVICT_TURNS = 3;

/**
 * Pure per-session LRU tracker recording the last turn index each hydrated MCP server
 * was used on, and computing which idle servers are eligible for eviction.
 */
export class McpSchemaLruTracker {
  private readonly turnCount = new Map<string, number>();
  private readonly lastUsedTurn = new Map<string, Map<string, number>>();
  private readonly maxIdleTurns: number;

  constructor(maxIdleTurns: number = DEFAULT_IDLE_MCP_EVICT_TURNS) {
    this.maxIdleTurns = Math.max(1, Math.floor(maxIdleTurns));
  }

  /** Current turn counter for `sessionId`. */
  currentTurn(sessionId: string): number {
    return this.turnCount.get(sessionId) ?? 0;
  }

  /** Mark `serverId` as actively used on the current turn (e.g. on initial hydration). */
  touch(sessionId: string, serverId: string, turn?: number): void {
    const t = turn ?? this.currentTurn(sessionId);
    const byServer = this.lastUsedTurn.get(sessionId) ?? new Map<string, number>();
    byServer.set(serverId, t);
    this.lastUsedTurn.set(sessionId, byServer);
  }

  /**
   * Advance the session's turn counter and touch every enabled MCP server whose
   * `<serverName>/*` tool was invoked during this turn.
   */
  recordTurn(
    sessionId: string,
    toolsUsed: readonly string[] | undefined,
    db: CortexDb,
    loadedServerIds: readonly string[],
  ): number {
    const nextTurn = this.currentTurn(sessionId) + 1;
    this.turnCount.set(sessionId, nextTurn);
    const byServer = this.lastUsedTurn.get(sessionId) ?? new Map<string, number>();
    // Seed any previously hydrated server that has no timestamp yet with turn-1 so it starts aging cleanly.
    for (const sid of loadedServerIds) {
      if (!byServer.has(sid)) byServer.set(sid, Math.max(0, nextTurn - 1));
    }
    if (toolsUsed && toolsUsed.length > 0) {
      const enabledByName = new Map(
        listMcpServers(db)
          .filter((s) => s.enabled !== 0)
          .map((s) => [s.name.toLowerCase(), s.server_id]),
      );
      for (const toolName of toolsUsed) {
        const slash = toolName.indexOf("/");
        if (slash <= 0) continue;
        const sid = enabledByName.get(toolName.slice(0, slash).toLowerCase());
        if (sid) byServer.set(sid, nextTurn);
      }
    }
    this.lastUsedTurn.set(sessionId, byServer);
    return nextTurn;
  }

  /**
   * Return server IDs eligible for LRU eviction (least-recently-used first):
   * loaded, not in `pinnedServerIds`, and `currentTurn - lastUsedTurn >= maxIdleTurns`.
   */
  selectIdleEvictions(
    sessionId: string,
    loadedServerIds: readonly string[],
    opts?: {
      readonly pinnedServerIds?: ReadonlySet<string> | undefined;
      readonly maxIdleTurns?: number | undefined;
    },
  ): string[] {
    const now = this.currentTurn(sessionId);
    const limit = Math.max(1, Math.floor(opts?.maxIdleTurns ?? this.maxIdleTurns));
    const pinned = opts?.pinnedServerIds ?? new Set<string>();
    const byServer = this.lastUsedTurn.get(sessionId);
    if (!byServer || loadedServerIds.length === 0) return [];
    const candidates: Array<{ serverId: string; lastTurn: number }> = [];
    for (const serverId of loadedServerIds) {
      if (pinned.has(serverId)) continue;
      const lastTurn = byServer.get(serverId) ?? 0;
      if (now - lastTurn >= limit) {
        candidates.push({ serverId, lastTurn });
      }
    }
    candidates.sort((a, b) => a.lastTurn - b.lastTurn);
    return candidates.map((c) => c.serverId);
  }

  /** Remove evicted server entries from the session's LRU map. */
  drop(sessionId: string, serverIds: readonly string[]): void {
    const byServer = this.lastUsedTurn.get(sessionId);
    if (!byServer) return;
    for (const id of serverIds) byServer.delete(id);
  }

  /** Clear all LRU state for a deleted or cleared session. */
  forget(sessionId: string): void {
    this.turnCount.delete(sessionId);
    this.lastUsedTurn.delete(sessionId);
  }
}

/**
 * Evict idle hydrated MCP servers from a live session's `ToolService`:
 * 1. Unregister `<serverName>/*` tools so `toolsShipped` shrinks immediately.
 * 2. Disconnect the idle MCP server transport.
 * 3. Re-register it via `registerLazyMCPServer` so any later cold `<server>/<tool>` call
 *    reloads it in 1 hop.
 */
export async function evictIdleMcpServersLive(params: {
  readonly db: CortexDb;
  readonly sessionId: string;
  readonly serverIds: readonly string[];
  readonly lazyState: McpLazyTurnState;
  readonly lru: McpSchemaLruTracker;
  readonly mountedServerIds?: Set<string> | undefined;
  readonly runOnRuntime: <A, E>(eff: Effect.Effect<A, E, unknown>) => Promise<A>;
}): Promise<string[]> {
  if (params.serverIds.length === 0) return [];
  const evictedNames: string[] = [];
  for (const serverId of params.serverIds) {
    const row = getMcpServer(params.db, serverId);
    params.lazyState.unload(params.sessionId, serverId);
    params.mountedServerIds?.delete(serverId);
    params.lru.drop(params.sessionId, [serverId]);
    if (!row) continue;
    const cfg = parseMcpConfig(row);
    const connectCfg = toMcpConnectConfig(cfg);
    const reRegisterCfg =
      connectCfg.transport !== undefined
        ? {
            ...connectCfg,
            ...(cfg.readOnly !== undefined ? { readOnly: cfg.readOnly } : {}),
            ...(cfg.defaultRiskLevel !== undefined ? { defaultRiskLevel: cfg.defaultRiskLevel } : {}),
            ...(cfg.trustAnnotations !== undefined ? { trustAnnotations: cfg.trustAnnotations } : {}),
            ...(cfg.trustMode !== undefined ? { trustMode: cfg.trustMode } : {}),
          }
        : undefined;
    try {
      await params.runOnRuntime(
        Effect.flatMap(ToolService, (ts) =>
          Effect.gen(function* () {
            const registered = yield* ts.listTools({ source: "mcp" });
            const serverPrefix = `${cfg.name}/`;
            for (const tool of registered) {
              if (tool.mcpServer === cfg.name || tool.name.startsWith(serverPrefix)) {
                yield* ts.unregisterTool(tool.name);
              }
            }
            yield* ts.disconnectMCPServer(cfg.name).pipe(Effect.ignore);
            if (row.enabled !== 0 && reRegisterCfg && ts.registerLazyMCPServer) {
              yield* ts.registerLazyMCPServer(reRegisterCfg).pipe(Effect.ignore);
            }
          }),
        ).pipe(Effect.catchAllDefect(() => Effect.void)),
      );
      evictedNames.push(cfg.name);
    } catch {
      // Best-effort runtime eviction; state is already cleared for next rebuild.
    }
  }
  return evictedNames;
}

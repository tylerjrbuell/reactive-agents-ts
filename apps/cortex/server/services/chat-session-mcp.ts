/**
 * Per-session live MCP lifecycle bridge for `ChatSessionService`.
 *
 * Manages lazy server registration, on-demand hydration, pre-turn high-confidence
 * auto-hydration, post-turn LRU eviction of idle schemas, and graceful server
 * disconnect when a cached chat session is disposed.
 */
import type { CortexDb } from "../db/toolset-queries.js";
import { listMcpServers } from "../db/mcp-queries.js";
import { Effect } from "effect";
import { ToolService } from "@reactive-agents/tools";
import { emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import { resolveToolPosture } from "./chat-tool-params.js";
import {
  hydrateMcpServerLive,
  makeLazyMcpLiveTracker,
  registerLazyMcpServersLive,
  type HydrateMcpServerResult,
  type LazyMcpLiveStatus,
  type McpLazyTurnState,
} from "./mcp-lazy-loader.js";
import { evictIdleMcpServersLive, type McpSchemaLruTracker } from "./mcp-schema-lru.js";
import { preHydrateMatchedMcpServers } from "./mcp-pre-hydrate.js";
import type { CortexDurableChatStore } from "./chat-durable-session.js";

/** Runtime runner accepting any Effect runnable against the agent's live runtime. */
export type SessionRuntimeRunner = <A, E>(eff: Effect.Effect<A, E, unknown>) => Promise<A>;

/** Dependencies required to wire live MCP lifecycle management for one chat session. */
export interface ChatSessionMcpDeps {
  readonly db: CortexDb;
  readonly sessionId: string;
  readonly agentConfig: Record<string, unknown>;
  readonly mcpLazy: McpLazyTurnState;
  readonly mcpLru: McpSchemaLruTracker;
  readonly durable: Pick<CortexDurableChatStore, "recordHydratedMcp" | "removeEvictedMcp">;
}

/** Pre-build callbacks passed into `buildChatAgentParams` before the agent runtime exists. */
export interface ChatSessionMcpCallbacks {
  readonly hydrateMcpServer: (serverId: string) => Promise<HydrateMcpServerResult>;
  readonly onMcpHydrationStatus: (serverId: string, status: "pending" | "mounted" | "failed", error?: string) => void;
  readonly mcpLiveStatus: LazyMcpLiveStatus;
}

/** Bound per-session MCP turn hooks and teardown handle. */
export interface BoundChatSessionMcp {
  readonly preHydrateMcpForTurn: (message: string) => Promise<readonly string[]>;
  readonly evictIdleMcpAfterTurn: (toolsUsed: readonly string[] | undefined) => Promise<readonly string[]>;
  readonly disconnect: () => void;
}

/** Two-phase MCP bridge: pass `callbacks` before building the agent, then call `bind()` with its runtime. */
export interface ChatSessionMcpHandle {
  readonly callbacks: ChatSessionMcpCallbacks;
  readonly bind: (runOnRuntime: SessionRuntimeRunner) => Promise<BoundChatSessionMcp>;
}

/**
 * Create a two-phase live MCP lifecycle bridge for a single built chat session.
 *
 * Phase 1 (`callbacks`) is passed into `buildChatAgentParams` before the agent exists.
 * Phase 2 (`bind`) attaches the built agent's runtime, registers unloaded servers for
 * 1-hop lazy hydration, and returns turn hooks (`preHydrateMcpForTurn`,
 * `evictIdleMcpAfterTurn`) plus `disconnect` for session teardown.
 */
export function createChatSessionMcp(deps: ChatSessionMcpDeps): ChatSessionMcpHandle {
  const { db, sessionId, agentConfig, mcpLazy, mcpLru, durable } = deps;
  const liveMcp = makeLazyMcpLiveTracker(mcpLazy.loadedIds(sessionId, db));
  const hydrateRef: { current?: (serverId: string) => Promise<HydrateMcpServerResult> } = {};

  const callbacks: ChatSessionMcpCallbacks = {
    hydrateMcpServer: (serverId) =>
      hydrateRef.current
        ? hydrateRef.current(serverId)
        : Promise.resolve({ ok: false, error: "agent runtime not ready yet" }),
    onMcpHydrationStatus: liveMcp.onStatus,
    mcpLiveStatus: liveMcp.status,
  };

  const bind = async (runOnRuntime: SessionRuntimeRunner): Promise<BoundChatSessionMcp> => {
    const syncConnectedFromToolService = async (): Promise<boolean> => {
      try {
        const servers = await runOnRuntime(
          Effect.flatMap(ToolService, (ts) => ts.listMCPServers()).pipe(
            Effect.catchAllDefect(() => Effect.succeed(undefined)),
          ),
        );
        if (servers === undefined) return false;
        const connected = servers.filter((s) => s.status === undefined || s.status === "connected");
        liveMcp.replaceConnectedNames(connected.map((s) => s.name));
        const idByName = new Map(listMcpServers(db).map((row) => [row.name.toLowerCase(), row.server_id]));
        for (const s of connected) {
          if (Array.isArray(s.tools) && s.tools.length > 0) {
            const sid = idByName.get(s.name.toLowerCase());
            if (sid) mcpLazy.recordAttached(sessionId, sid, s.tools);
          }
        }
        return true;
      } catch {
        return false;
      }
    };

    hydrateRef.current = async (serverId) => {
      const res = await hydrateMcpServerLive(db, serverId, runOnRuntime);
      if (res.ok) {
        const synced = await syncConnectedFromToolService();
        if (!synced) liveMcp.connectedNames.add(res.serverName);
        mcpLru.touch(sessionId, serverId);
        durable.recordHydratedMcp(sessionId, {
          serverId,
          serverName: res.serverName,
          hydratedAt: Date.now(),
          toolCount: res.tools.length,
        });
      }
      return res;
    };

    // Cold `<server>/<tool>` calls connect in one hop (framework lazy hydrator). Servers already
    // connected at build (explicit ids, restored loads) are skipped; everything registered here is
    // tracked in `lazyRegisteredNames`, so `disconnect` disconnects any that auto-connected.
    const explicitIds = Array.isArray(agentConfig.mcpServerIds)
      ? agentConfig.mcpServerIds.filter((id): id is string => typeof id === "string")
      : [];
    const lazyRegistered = await registerLazyMcpServersLive(
      db,
      resolveToolPosture(agentConfig),
      new Set([...liveMcp.mounted, ...explicitIds]),
      runOnRuntime,
    );
    const lazyRegisteredNames = new Set(lazyRegistered);
    await syncConnectedFromToolService();

    const disconnect = (): void => {
      const disconnectNames = new Set([...liveMcp.connectedNames, ...lazyRegisteredNames]);
      liveMcp.replaceConnectedNames([]);
      lazyRegisteredNames.clear();
      if (disconnectNames.size === 0) return;
      const names = [...disconnectNames];
      void runOnRuntime(
        Effect.flatMap(ToolService, (ts) =>
          Effect.forEach(names, (name) =>
            ts.disconnectMCPServer(name).pipe(
              Effect.catchAll((err) =>
                emitErrorSwallowed({ site: "cortex/server/services/chat-session-mcp.ts:mcp-disconnect", tag: errorTag(err) }),
              ),
            ),
          ),
        ),
      ).catch(() => {});
    };

    const explicitDiscover =
      (agentConfig.rawConfig as { tools?: { disclosure?: unknown } } | undefined)?.tools?.disclosure === "discover";

    const preHydrateMcpForTurn = async (message: string): Promise<readonly string[]> => {
      if (!hydrateRef.current || explicitDiscover) return [];
      const res = await preHydrateMatchedMcpServers({
        db,
        sessionId,
        task: message,
        state: mcpLazy,
        loadedServerIds: liveMcp.mounted,
        hydrateServer: hydrateRef.current,
        onHydrationStatus: liveMcp.onStatus,
      });
      return res.tools;
    };

    const pinnedMcpIds = new Set(explicitIds);
    const evictIdleMcpAfterTurn = async (toolsUsed: readonly string[] | undefined): Promise<readonly string[]> => {
      const loaded = mcpLazy.loadedIds(sessionId, db);
      mcpLru.recordTurn(sessionId, toolsUsed, db, loaded);
      const idleIds = mcpLru.selectIdleEvictions(sessionId, loaded, { pinnedServerIds: pinnedMcpIds });
      if (idleIds.length === 0) {
        await syncConnectedFromToolService();
        return [];
      }
      const evicted = await evictIdleMcpServersLive({
        db,
        sessionId,
        serverIds: idleIds,
        lazyState: mcpLazy,
        lru: mcpLru,
        mountedServerIds: liveMcp.mounted,
        runOnRuntime,
      });
      await syncConnectedFromToolService();
      durable.removeEvictedMcp(sessionId, evicted);
      return evicted;
    };

    return { preHydrateMcpForTurn, evictIdleMcpAfterTurn, disconnect };
  };

  return { callbacks, bind };
}

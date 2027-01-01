import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { ToolService } from "@reactive-agents/tools";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import { McpLazyTurnState } from "../services/mcp-lazy-loader.js";
import { McpSchemaLruTracker } from "../services/mcp-schema-lru.js";
import { createChatSessionMcp } from "../services/chat-session-mcp.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

interface FakeToolServiceRecorder {
  readonly registered: string[];
  readonly connected: string[];
  readonly disconnected: string[];
  readonly unregistered: string[];
  readonly activeServers: Map<string, { readonly name: string; readonly status: "connected" | "disconnected" | "error"; readonly tools: readonly string[] }>;
  readonly runOnRuntime: <A, E>(eff: Effect.Effect<A, E, unknown>) => Promise<A>;
}

function makeFakeToolRuntime(
  toolsByServer: Readonly<Record<string, readonly string[]>>,
  initialConnected: readonly string[] = [],
): FakeToolServiceRecorder {
  const registered: string[] = [];
  const connected: string[] = [];
  const disconnected: string[] = [];
  const unregistered: string[] = [];
  const activeServers = new Map<
    string,
    { readonly name: string; readonly status: "connected" | "disconnected" | "error"; readonly tools: readonly string[] }
  >();
  for (const name of initialConnected) {
    activeServers.set(name, { name, status: "connected", tools: [...(toolsByServer[name] ?? [])] });
  }

  const service = ToolService.of({
    execute: () => Effect.die("unused"),
    register: () => Effect.void,
    listTools: () => Effect.succeed([]),
    getTool: () => Effect.die("unused"),
    toFunctionCallingFormat: () => Effect.succeed([]),
    listMCPServers: () =>
      Effect.sync(() =>
        [...activeServers.values()].map((s) => ({
          name: s.name,
          version: "1.0.0",
          transport: "stdio" as const,
          status: s.status,
          tools: s.tools,
        })),
      ),
    registerLazyMCPServer: (cfg) =>
      Effect.sync(() => {
        registered.push(cfg.name);
      }),
    connectMCPServer: (cfg) =>
      Effect.sync(() => {
        connected.push(cfg.name);
        const tools = [...(toolsByServer[cfg.name] ?? [])];
        activeServers.set(cfg.name, { name: cfg.name, status: "connected", tools });
        return {
          name: cfg.name,
          version: "1.0.0",
          transport: cfg.transport ?? "stdio",
          status: "connected" as const,
          tools,
        };
      }),
    disconnectMCPServer: (name) =>
      Effect.sync(() => {
        disconnected.push(name);
        activeServers.delete(name);
      }),
    unregisterTool: (name) =>
      Effect.sync(() => {
        unregistered.push(name);
      }),
  });

  const runOnRuntime = async <A, E>(eff: Effect.Effect<A, E, unknown>): Promise<A> =>
    Effect.runPromise(
      Effect.provideService(eff as Effect.Effect<A, E, ToolService>, ToolService, service),
    );

  return { registered, connected, disconnected, unregistered, activeServers, runOnRuntime };
}

describe("createChatSessionMcp", () => {
  it("returns not-ready error before bind() is called", async () => {
    const db = makeDb();
    const mcp = createChatSessionMcp({
      db,
      sessionId: "sess-1",
      agentConfig: {},
      mcpLazy: new McpLazyTurnState(),
      mcpLru: new McpSchemaLruTracker(),
      durable: {
        recordHydratedMcp: () => {},
        removeEvictedMcp: () => {},
      },
    });

    const res = await mcp.callbacks.hydrateMcpServer("srv-1");
    expect(res).toEqual({ ok: false, error: "agent runtime not ready yet" });
    db.close();
  });

  it("lazy-registers unloaded servers, hydrates live, records durable state, and disconnects once", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-pinned", {
      name: "pinned",
      transport: "stdio",
      command: "npx",
      args: ["-y", "pinned-mcp"],
    });
    insertMcpServer(db, "srv-docs", {
      name: "docs",
      transport: "stdio",
      command: "npx",
      args: ["-y", "docs-mcp"],
    });
    replaceMcpCachedTools(db, "srv-docs", [
      { toolName: "docs/search_guides", description: "Search framework documentation guides" },
    ]);

    const recordedHydrations: Array<{ serverId: string; serverName: string | undefined; toolCount: number | undefined }> = [];
    const removedEvictions: string[][] = [];
    const runtime = makeFakeToolRuntime({ docs: ["docs/search_guides"] });
    const mcpLazy = new McpLazyTurnState();
    const mcpLru = new McpSchemaLruTracker(2);

    const handle = createChatSessionMcp({
      db,
      sessionId: "sess-2",
      agentConfig: { toolPosture: "auto", mcpServerIds: ["srv-pinned"] },
      mcpLazy,
      mcpLru,
      durable: {
        recordHydratedMcp: (_sid, info) => {
          recordedHydrations.push({
            serverId: info.serverId,
            serverName: info.serverName,
            toolCount: info.toolCount,
          });
        },
        removeEvictedMcp: (_sid, ids) => {
          removedEvictions.push([...ids]);
        },
      },
    });

    const bound = await handle.bind(runtime.runOnRuntime);

    // Explicit pinned server is skipped from lazy registration; unloaded docs server is registered.
    expect(runtime.registered).toEqual(["docs"]);

    // Pre-hydrate matches explicit server mention in user message.
    const preHydrated = await bound.preHydrateMcpForTurn("check the docs server for routing");
    expect(preHydrated).toEqual(["docs/search_guides"]);
    expect(runtime.connected).toEqual(["docs"]);
    expect(recordedHydrations).toEqual([{ serverId: "srv-docs", serverName: "docs", toolCount: 1 }]);

    // After 2 idle turns without using docs/*, LRU evicts docs (while pinned stays untouched).
    expect(await bound.evictIdleMcpAfterTurn([])).toEqual([]);
    expect(await bound.evictIdleMcpAfterTurn([])).toEqual(["docs"]);
    expect(removedEvictions).toEqual([["docs"]]);

    // Disconnects tracked servers and is idempotent on subsequent calls.
    bound.disconnect();
    await new Promise((r) => setTimeout(r, 10));
    const countAfterFirst = runtime.disconnected.length;
    expect(runtime.disconnected).toContain("docs");

    bound.disconnect();
    await new Promise((r) => setTimeout(r, 10));
    expect(runtime.disconnected.length).toBe(countAfterFirst);

    db.close();
  });

  it("skips pre-hydration when rawConfig.tools.disclosure is discover", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-docs", {
      name: "docs",
      transport: "stdio",
      command: "npx",
      args: ["-y", "docs-mcp"],
    });
    replaceMcpCachedTools(db, "srv-docs", [
      { toolName: "docs/search_guides", description: "Search framework documentation guides" },
    ]);

    const runtime = makeFakeToolRuntime({ docs: ["docs/search_guides"] });
    const handle = createChatSessionMcp({
      db,
      sessionId: "sess-3",
      agentConfig: { rawConfig: { tools: { disclosure: "discover" } } },
      mcpLazy: new McpLazyTurnState(),
      mcpLru: new McpSchemaLruTracker(),
      durable: {
        recordHydratedMcp: () => {},
        removeEvictedMcp: () => {},
      },
    });

    const bound = await handle.bind(runtime.runOnRuntime);
    const tools = await bound.preHydrateMcpForTurn("check the docs server");
    expect(tools).toEqual([]);
    expect(runtime.connected).toEqual([]);
    db.close();
  });

  it("syncs canonical ToolService.listMCPServers() across bind, hydrate, evict, and disconnect", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-pinned", {
      name: "pinned",
      transport: "stdio",
      command: "npx",
      args: ["-y", "pinned-mcp"],
    });
    insertMcpServer(db, "srv-docs", {
      name: "docs",
      transport: "stdio",
      command: "npx",
      args: ["-y", "docs-mcp"],
    });
    replaceMcpCachedTools(db, "srv-docs", [
      { toolName: "docs/search_guides", description: "Search guides" },
    ]);

    const runtime = makeFakeToolRuntime({ pinned: ["pinned/ping"], docs: ["docs/search_guides"] }, ["pinned"]);
    // Include a disconnected server to verify non-connected statuses are filtered out.
    runtime.activeServers.set("broken", { name: "broken", status: "error", tools: [] });

    const mcpLazy = new McpLazyTurnState();
    const mcpLru = new McpSchemaLruTracker(1);
    const handle = createChatSessionMcp({
      db,
      sessionId: "sess-canonical-sync",
      agentConfig: { toolPosture: "auto", mcpServerIds: ["srv-pinned"] },
      mcpLazy,
      mcpLru,
      durable: { recordHydratedMcp: () => {}, removeEvictedMcp: () => {} },
    });

    // Before bind: canonical sync has not occurred yet.
    expect(handle.callbacks.mcpLiveStatus.isCanonicalSynced?.()).toBe(false);

    // On bind: synced from ToolService.listMCPServers() (only status === "connected").
    const bound = await handle.bind(runtime.runOnRuntime);
    expect(handle.callbacks.mcpLiveStatus.isCanonicalSynced?.()).toBe(true);
    expect([...(handle.callbacks.mcpLiveStatus.connectedServerNames ?? [])]).toEqual(["pinned"]);
    expect(mcpLazy.attachedTools("sess-canonical-sync", "srv-pinned")).toEqual(["pinned/ping"]);
    expect(mcpLazy.attachedTools("sess-canonical-sync", "srv-docs")).toBeUndefined();

    // On hydrate: docs joins the canonical connected set.
    const hydrated = await handle.callbacks.hydrateMcpServer("srv-docs");
    expect(hydrated.ok).toBe(true);
    mcpLazy.load("sess-canonical-sync", "srv-docs");
    expect([...(handle.callbacks.mcpLiveStatus.connectedServerNames ?? [])].sort()).toEqual(["docs", "pinned"]);

    // On evict: docs is disconnected and removed from canonical connected set while pinned remains.
    const evicted = await bound.evictIdleMcpAfterTurn([]);
    expect(evicted).toEqual(["docs"]);
    expect([...(handle.callbacks.mcpLiveStatus.connectedServerNames ?? [])]).toEqual(["pinned"]);

    // On disconnect: canonical connected set is cleared immediately.
    bound.disconnect();
    expect([...(handle.callbacks.mcpLiveStatus.connectedServerNames ?? [])]).toEqual([]);
    db.close();
  });

  it("keeps context7 and reactive-agents-docs lazy across Turn 1 and Turn 2 retry of the Umami + Notion docs-site prompt", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-umami", {
      name: "umami",
      transport: "stdio",
      command: "npx",
      args: ["-y", "umami-mcp"],
    });
    replaceMcpCachedTools(db, "srv-umami", [
      { toolName: "umami/get_website_stats", description: "Fetch website analytics and visitor stats from Umami" },
    ]);

    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "notion-mcp"],
    });
    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/create_page", description: "Create a report page in Notion" },
    ]);

    insertMcpServer(db, "srv-context7", {
      name: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "context7-mcp"],
    });
    replaceMcpCachedTools(db, "srv-context7", [
      { toolName: "context7/get-library-docs", description: "Fetch up-to-date library docs for a framework or docs site" },
      { toolName: "context7/resolve-library-id", description: "Resolve library ID for documentation lookup" },
    ]);

    insertMcpServer(db, "srv-ra-docs", {
      name: "reactive-agents-docs",
      transport: "stdio",
      command: "npx",
      args: ["-y", "reactive-agents-docs-mcp"],
    });
    replaceMcpCachedTools(db, "srv-ra-docs", [
      { toolName: "reactive-agents-docs/search_docs", description: "Search the Reactive Agents docs site" },
    ]);

    const prompt =
      "Analyze my umami website stats for the Reactive Agents docs site for the last week and create a full analysis report in Notion";

    const recordedHydrations: string[] = [];
    const runtime = makeFakeToolRuntime({
      umami: ["umami/get_website_stats"],
      notion: ["notion/create_page"],
      context7: ["context7/get-library-docs", "context7/resolve-library-id"],
      "reactive-agents-docs": ["reactive-agents-docs/search_docs"],
    });
    const mcpLazy = new McpLazyTurnState();
    const mcpLru = new McpSchemaLruTracker(2);

    const handle = createChatSessionMcp({
      db,
      sessionId: "sess-retry-umami-notion",
      agentConfig: { toolPosture: "auto" },
      mcpLazy,
      mcpLru,
      durable: {
        recordHydratedMcp: (_sid, info) => {
          recordedHydrations.push(info.serverId);
        },
        removeEvictedMcp: () => {},
      },
    });

    const bound = await handle.bind(runtime.runOnRuntime);
    expect([...runtime.registered].sort()).toEqual([
      "context7",
      "notion",
      "reactive-agents-docs",
      "umami",
    ]);

    // Turn 1: explicit standalone mentions hydrate umami + notion only; context7 & reactive-agents-docs stay lazy.
    const turn1Tools = await bound.preHydrateMcpForTurn(prompt);
    expect([...turn1Tools].sort()).toEqual(["notion/create_page", "umami/get_website_stats"]);
    expect([...runtime.connected].sort()).toEqual(["notion", "umami"]);
    expect([...handle.callbacks.mcpLiveStatus.mountedServerIds].sort()).toEqual(["srv-notion", "srv-umami"]);
    expect([...(handle.callbacks.mcpLiveStatus.connectedServerNames ?? [])].sort()).toEqual(["notion", "umami"]);
    expect([...mcpLazy.loadedIds("sess-retry-umami-notion", db)].sort()).toEqual(["srv-notion", "srv-umami"]);
    expect([...recordedHydrations].sort()).toEqual(["srv-notion", "srv-umami"]);

    // Turn 2 retry: umami + notion are already sticky; context7 (get-library-docs) and reactive-agents-docs must remain unhydrated.
    const turn2Tools = await bound.preHydrateMcpForTurn(prompt);
    expect(turn2Tools).toEqual([]);
    expect([...runtime.connected].sort()).toEqual(["notion", "umami"]);
    expect([...handle.callbacks.mcpLiveStatus.mountedServerIds].sort()).toEqual(["srv-notion", "srv-umami"]);
    expect([...(handle.callbacks.mcpLiveStatus.connectedServerNames ?? [])].sort()).toEqual(["notion", "umami"]);
    expect([...mcpLazy.loadedIds("sess-retry-umami-notion", db)].sort()).toEqual(["srv-notion", "srv-umami"]);
    expect([...recordedHydrations].sort()).toEqual(["srv-notion", "srv-umami"]);

    bound.disconnect();
    db.close();
  });
});

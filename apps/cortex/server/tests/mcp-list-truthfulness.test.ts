import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import { createChatSession } from "../db/chat-queries.js";
import {
  LOAD_MCP_SERVER_TOOL_NAME,
  McpLazyTurnState,
  makeLazyMcpLiveTracker,
} from "../services/mcp-lazy-loader.js";
import { composeChatControlExtensions } from "../services/cortex-chat-extensions.js";
import { resolveConnectedMcpServerNames } from "../services/mcp-connected-names.js";
import { CORTEX_TOOL_NAME } from "../ops/cortex-chat-tool.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

describe("cortex(op='mcp.list') truthfulness after load_mcp_server", () => {
  const dbs: Database[] = [];

  afterEach(() => {
    while (dbs.length > 0) dbs.pop()?.close();
  });

  it("reports connected:false before load_mcp_server and connected:true immediately after live load_mcp_server succeeds", async () => {
    const db = makeDb();
    dbs.push(db);

    insertMcpServer(db, "srv-context7", {
      name: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
    });
    replaceMcpCachedTools(db, "srv-context7", [
      { toolName: "context7/resolve-library-id", description: "Resolve library ID" },
      { toolName: "context7/query-docs", description: "Query library docs" },
    ]);

    insertMcpServer(db, "srv-github", {
      name: "github",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
    });

    const sessionId = createChatSession(db, {
      name: "mcp-truthfulness",
      agentConfig: { toolPosture: "auto", enableTools: true },
    });

    const opFixture = makeTestCortexOpDeps({ db });
    try {
      const mcpLazy = new McpLazyTurnState();
      const liveMcp = makeLazyMcpLiveTracker(mcpLazy.loadedIds(sessionId, db));

      const ext = composeChatControlExtensions({
        sessionId,
        agentControl: false,
        posture: "auto",
        sessionControl: undefined,
        cortexOps: opFixture.deps,
        lazyMcp: {
          db,
          state: mcpLazy,
          agentConfig: { toolPosture: "auto", enableTools: true, tools: [CORTEX_TOOL_NAME] },
          hydrateServer: async (serverId) => {
            if (serverId === "srv-context7") {
              liveMcp.connectedNames.add("context7");
              return {
                ok: true,
                serverName: "context7",
                tools: ["context7/resolve-library-id", "context7/query-docs"],
              };
            }
            return { ok: false, error: "connection refused" };
          },
          onHydrationStatus: liveMcp.onStatus,
          liveStatus: liveMcp.status,
        },
      });

      const cortexTool = ext.extraTools.find((t) => t.definition.name === CORTEX_TOOL_NAME);
      const loadMcpTool = ext.extraTools.find((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME);
      expect(cortexTool).toBeDefined();
      expect(loadMcpTool).toBeDefined();

      // 1. Before loading: both enabled servers report connected: false
      const before = (await Effect.runPromise(
        cortexTool!.handler({ op: "mcp.list" }),
      )) as { servers: Array<{ name: string; connected: boolean; enabled: boolean }> };
      const ctx7Before = before.servers.find((s) => s.name === "context7");
      const ghBefore = before.servers.find((s) => s.name === "github");
      expect(ctx7Before?.connected).toBe(false);
      expect(ghBefore?.connected).toBe(false);

      // 2. Load context7 live -> loaded: true, live: true
      const loadRaw = (await Effect.runPromise(
        loadMcpTool!.handler({ server: "context7" }),
      )) as string;
      const loadParsed = JSON.parse(loadRaw) as { loaded: boolean; live: boolean; name: string };
      expect(loadParsed.loaded).toBe(true);
      expect(loadParsed.live).toBe(true);

      // 3. Immediately call cortex(op='mcp.list') -> context7 MUST be connected: true, github still false
      const after = (await Effect.runPromise(
        cortexTool!.handler({ op: "mcp.list" }),
      )) as { servers: Array<{ name: string; connected: boolean; enabled: boolean }> };
      const ctx7After = after.servers.find((s) => s.name === "context7");
      const ghAfter = after.servers.find((s) => s.name === "github");
      expect(ctx7After?.connected).toBe(true);
      expect(ghAfter?.connected).toBe(false);

      // 4. Failed load of github keeps github connected: false
      const failRaw = (await Effect.runPromise(
        loadMcpTool!.handler({ server: "github" }),
      )) as string;
      const failParsed = JSON.parse(failRaw) as { loaded: boolean; live: boolean };
      expect(failParsed.loaded).toBe(false);
      const afterFail = (await Effect.runPromise(
        cortexTool!.handler({ op: "mcp.list" }),
      )) as { servers: Array<{ name: string; connected: boolean }> };
      expect(afterFail.servers.find((s) => s.name === "github")?.connected).toBe(false);
      expect(afterFail.servers.find((s) => s.name === "context7")?.connected).toBe(true);
    } finally {
      opFixture.close();
    }
  });

  it("reports connected:true for explicitly attached mcpServerIds in explicit posture", async () => {
    const db = makeDb();
    dbs.push(db);

    insertMcpServer(db, "srv-context7", {
      name: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
    });
    const sessionId = createChatSession(db, {
      name: "mcp-explicit",
      agentConfig: { toolPosture: "explicit", enableTools: true, mcpServerIds: ["srv-context7"] },
    });

    const opFixture = makeTestCortexOpDeps({ db });
    try {
      const ext = composeChatControlExtensions({
        sessionId,
        agentControl: false,
        posture: "explicit",
        sessionControl: undefined,
        cortexOps: opFixture.deps,
        lazyMcp: {
          db,
          state: new McpLazyTurnState(),
          agentConfig: {
            toolPosture: "explicit",
            enableTools: true,
            tools: [CORTEX_TOOL_NAME],
            mcpServerIds: ["srv-context7"],
          },
        },
      });
      const cortexTool = ext.extraTools.find((t) => t.definition.name === CORTEX_TOOL_NAME);
      expect(cortexTool).toBeDefined();
      const res = (await Effect.runPromise(
        cortexTool!.handler({ op: "mcp.list" }),
      )) as { servers: Array<{ name: string; connected: boolean }> };
      expect(res.servers.find((s) => s.name === "context7")?.connected).toBe(true);
    } finally {
      opFixture.close();
    }
  });

  it("uses canonical synced ToolService state exclusively once bound (no stale 5-way merge after eviction/disconnect)", () => {
    const db = makeDb();
    dbs.push(db);
    insertMcpServer(db, "srv-a", { name: "alpha", transport: "stdio", command: "npx", args: ["-y", "a"] });
    insertMcpServer(db, "srv-b", { name: "beta", transport: "stdio", command: "npx", args: ["-y", "b"] });

    const state = new McpLazyTurnState();
    state.load("sess-canon", "srv-b");
    const live = makeLazyMcpLiveTracker(["srv-a", "srv-b"]);

    // Pre-bind fallback: resolves configuredServerIds + state.loadedIds.
    const preBind = resolveConnectedMcpServerNames({
      db,
      sessionId: "sess-canon",
      state,
      configuredServerIds: ["srv-a"],
      liveStatus: live.status,
    });
    expect([...preBind].sort()).toEqual(["alpha", "beta"]);

    // Once ToolService syncs canonical connected names (e.g. beta was evicted), stale state/configured IDs do NOT leak.
    live.replaceConnectedNames(["alpha"]);
    const afterSync = resolveConnectedMcpServerNames({
      db,
      sessionId: "sess-canon",
      state,
      configuredServerIds: ["srv-a"],
      liveStatus: live.status,
    });
    expect([...afterSync]).toEqual(["alpha"]);

    // After disconnect (canonical empty set), reports empty even if configuredServerIds/state still hold IDs.
    live.replaceConnectedNames([]);
    const afterDisconnect = resolveConnectedMcpServerNames({
      db,
      sessionId: "sess-canon",
      state,
      configuredServerIds: ["srv-a"],
      liveStatus: live.status,
    });
    expect([...afterDisconnect]).toEqual([]);
  });
});

import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { makeDiscoverToolsHandler } from "@reactive-agents/tools";
import { applySchema } from "../db/schema.js";
import {
  insertMcpServer,
  replaceMcpCachedTools,
  setMcpServerEnabled,
} from "../db/mcp-queries.js";
import {
  LOAD_MCP_SERVER_TOOL_NAME,
  McpLazyTurnState,
  availableLazyServers,
  composeLazyMcpExtensions,
  formatMcpCatalogSystemLine,
  makeLoadMcpServerTool,
} from "../services/mcp-lazy-loader.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

describe("availableLazyServers", () => {
  it("lists unloaded enabled MCP servers and excludes disabled or connected ones", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "notion-mcp"],
    });
    insertMcpServer(db, "srv-airbnb", {
      name: "airbnb",
      transport: "stdio",
      command: "npx",
      args: ["-y", "airbnb-mcp"],
    });
    insertMcpServer(db, "srv-disabled", {
      name: "slack",
      transport: "stdio",
      command: "npx",
      args: ["-y", "slack-mcp"],
    });
    setMcpServerEnabled(db, "srv-disabled", false);

    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/search", description: "Search pages" },
      { toolName: "notion/get_page", description: "Fetch page" },
    ]);
    replaceMcpCachedTools(db, "srv-airbnb", [
      { toolName: "airbnb/search_listings", description: "Search listings" },
    ]);

    expect(availableLazyServers(db)).toEqual([
      { name: "airbnb", toolCount: 1, loadToolName: LOAD_MCP_SERVER_TOOL_NAME, loadToolParam: "server" },
      { name: "notion", toolCount: 2, loadToolName: LOAD_MCP_SERVER_TOOL_NAME, loadToolParam: "server" },
    ]);

    const state = new McpLazyTurnState();
    state.load("sess-1", "srv-airbnb");
    const loaded = new Set(state.loadedIds("sess-1", db));

    expect(availableLazyServers(db, loaded)).toEqual([
      { name: "notion", toolCount: 2, loadToolName: LOAD_MCP_SERVER_TOOL_NAME, loadToolParam: "server" },
    ]);
  });

  it("surfaces the load_mcp_server hint from discover-tools only until the server is loaded", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "notion-mcp"],
    });
    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/search", description: "Search pages" },
      { toolName: "notion/get_page", description: "Fetch page" },
    ]);

    const loaded = new Set<string>();
    const discover = makeDiscoverToolsHandler({
      getAllToolDefinitions: () => [],
      availableLazyServers: () => availableLazyServers(db, loaded),
    });

    const before = String(
      await Effect.runPromise(discover({ query: "notion search pages" })),
    );
    expect(before).toContain(
      "Lazy MCP server 'notion' (2 tools) is available but NOT loaded yet.",
    );
    expect(before).toContain("load_mcp_server({ server: 'notion' })");

    loaded.add("srv-notion");
    const after = String(
      await Effect.runPromise(discover({ query: "notion search pages" })),
    );
    expect(after).not.toContain("Lazy MCP server 'notion'");
  });
});

describe("makeLoadMcpServerTool connector offer metadata", () => {
  it("returns structured connector offer metadata when a registered MCP server is disabled", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-slack", {
      name: "slack",
      transport: "stdio",
      command: "npx",
      args: ["-y", "slack-mcp"],
    });
    setMcpServerEnabled(db, "srv-slack", false);
    replaceMcpCachedTools(db, "srv-slack", [
      { toolName: "slack/post_message", description: "Post message" },
      { toolName: "slack/list_channels", description: "List channels" },
    ]);

    const tool = makeLoadMcpServerTool({ db, onLoad: () => {} });
    const raw = await Effect.runPromise(tool.handler({ server: "slack" }));
    const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
    expect(parsed.loaded).toBe(false);
    expect(parsed.offer).toBe(true);
    expect(parsed.serverId).toBe("srv-slack");
    expect(parsed.name).toBe("slack");
    expect(parsed.transport).toBe("stdio");
    expect(parsed.status).toBe("disabled");
    expect(parsed.toolCount).toBe(2);
    expect(String(parsed.error)).toContain("disabled");
  });

  it("returns a not-connected connector offer when the requested server is not registered", async () => {
    const db = makeDb();
    const tool = makeLoadMcpServerTool({ db, onLoad: () => {} });
    const raw = await Effect.runPromise(tool.handler({ server: "notion" }));
    const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
    expect(parsed.loaded).toBe(false);
    expect(parsed.offer).toBe(true);
    expect(parsed.name).toBe("notion");
    expect(parsed.status).toBe("not-connected");
    expect(parsed.toolCount).toBe(0);
  });

  it("returns concise already-loaded status without tools dump when already in loadedServerIds", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "notion-mcp"],
    });
    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/search", description: "Search pages" },
      { toolName: "notion/get_page", description: "Fetch page" },
    ]);

    let onLoadCalls = 0;
    const tool = makeLoadMcpServerTool({
      db,
      loadedServerIds: new Set(["srv-notion"]),
      onLoad: () => {
        onLoadCalls += 1;
        return true;
      },
    });
    const raw = await Effect.runPromise(tool.handler({ server: "notion" }));
    const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
    expect(onLoadCalls).toBe(0);
    expect(parsed.loaded).toBe(true);
    expect(parsed.alreadyLoaded).toBe(true);
    expect(parsed.serverId).toBe("srv-notion");
    expect(parsed.name).toBe("notion");
    expect(parsed.toolCount).toBe(2);
    expect(parsed.tools).toBeUndefined();
    expect(String(parsed.message)).toContain("already loaded");
    db.close();
  });

  it("returns concise already-loaded status without tools dump when onLoad returns false", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-umami", {
      name: "umami",
      transport: "stdio",
      command: "npx",
      args: ["-y", "umami-mcp"],
    });
    replaceMcpCachedTools(db, "srv-umami", [
      { toolName: "umami/stats", description: "Fetch stats" },
      { toolName: "umami/events", description: "List events" },
    ]);

    const state = new McpLazyTurnState();
    const ext = composeLazyMcpExtensions({
      sessionId: "sess-dup",
      db,
      state,
      posture: "auto",
    });
    const tool = ext.extraTools.find((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME);
    expect(tool).toBeDefined();

    const first = JSON.parse(String(await Effect.runPromise(tool!.handler({ server: "umami" })))) as Record<string, unknown>;
    expect(first.loaded).toBe(true);
    expect(first.alreadyLoaded).toBeUndefined();
    expect(Array.isArray(first.tools)).toBe(true);
    expect(String(first.message)).toContain("next turn");

    const second = JSON.parse(String(await Effect.runPromise(tool!.handler({ server: "umami" })))) as Record<string, unknown>;
    expect(second.loaded).toBe(true);
    expect(second.alreadyLoaded).toBe(true);
    expect(second.serverId).toBe("srv-umami");
    expect(second.name).toBe("umami");
    expect(second.toolCount).toBe(2);
    expect(second.tools).toBeUndefined();
    expect(String(second.message)).toContain("already loaded");
    db.close();
  });

  it("excludes connectedServerIds from system prompt line and truthfully notes next-turn loading", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "notion-mcp"],
    });
    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/search", description: "Search pages" },
    ]);
    insertMcpServer(db, "srv-airbnb", {
      name: "airbnb",
      transport: "stdio",
      command: "npx",
      args: ["-y", "airbnb-mcp"],
    });
    replaceMcpCachedTools(db, "srv-airbnb", [
      { toolName: "airbnb/search", description: "Search listings" },
    ]);

    const line = formatMcpCatalogSystemLine(db, new Set(["srv-notion"]));
    expect(line).toBeDefined();
    expect(line).toContain("airbnb (1 tools)");
    expect(line).not.toContain("notion");
    expect(line).toContain("next turn");

    const ext = composeLazyMcpExtensions({
      sessionId: "sess-connected",
      db,
      state: new McpLazyTurnState(),
      posture: "auto",
      connectedServerIds: ["srv-notion"],
    });
    expect(ext.systemLines[0]).toContain("airbnb (1 tools)");
    expect(ext.systemLines[0]).not.toContain("notion");
    expect(ext.systemLines[0]).toContain("next turn");
    const tool = ext.extraTools.find((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME);
    expect(tool?.definition.description).toContain("next turn");
    db.close();
  });

  it("hydrates live with compact summary and fails honestly without marking loaded", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "notion-mcp"],
    });
    const manyTools = Array.from({ length: 20 }, (_, i) => ({
      toolName: `notion/tool-${i}`,
      description: `Tool ${i}`,
    }));
    replaceMcpCachedTools(db, "srv-notion", manyTools);

    const state = new McpLazyTurnState();
    const statuses: Array<[string, string, string | undefined]> = [];
    let shouldFail = false;

    const ext = composeLazyMcpExtensions({
      sessionId: "sess-live",
      db,
      state,
      posture: "auto",
      hydrateServer: async () =>
        shouldFail
          ? { ok: false, error: "401 unauthorized", authRequired: true }
          : { ok: true, serverName: "notion", tools: manyTools.map((t) => t.toolName.slice("notion/".length)) },
      onHydrationStatus: (id, status, error) => statuses.push([id, status, error]),
    });

    expect(ext.systemLines[0]).toContain("connect live");
    const tool = ext.extraTools.find((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME)!;
    expect(tool.definition.description).toContain("live");

    // Negative path first: failure must not mark loaded or call state.load.
    shouldFail = true;
    const failed = JSON.parse(String(await Effect.runPromise(tool.handler({ server: "notion" })))) as Record<string, unknown>;
    expect(failed.loaded).toBe(false);
    expect(failed.live).toBe(false);
    expect(failed.status).toBe("needs-sign-in");
    expect(String(failed.message)).toContain("could not connect mid-run");
    expect(state.loadedIds("sess-live", db)).toEqual([]);
    expect(availableLazyServers(db, new Set(), { failedServers: new Map([["srv-notion", "401 unauthorized"]]) })).toEqual([
      {
        name: "notion",
        toolCount: 20,
        loadToolName: LOAD_MCP_SERVER_TOOL_NAME,
        loadToolParam: "server",
        status: "failed",
        error: "401 unauthorized",
      },
    ]);

    // Positive path: live connect returns compact summary capped at 12 sampleTools.
    shouldFail = false;
    const ok = JSON.parse(String(await Effect.runPromise(tool.handler({ server: "notion" })))) as Record<string, unknown>;
    expect(ok.loaded).toBe(true);
    expect(ok.live).toBe(true);
    expect(ok.toolCount).toBe(20);
    expect(ok.tools).toBeUndefined();
    expect(Array.isArray(ok.sampleTools)).toBe(true);
    expect((ok.sampleTools as string[]).length).toBe(12);
    expect(String(ok.message)).toContain("now connected and ready");
    expect(state.loadedIds("sess-live", db)).toEqual(["srv-notion"]);
    expect(statuses).toEqual([
      ["srv-notion", "pending", undefined],
      ["srv-notion", "failed", "401 unauthorized"],
      ["srv-notion", "pending", undefined],
      ["srv-notion", "mounted", undefined],
    ]);
    db.close();
  });
});

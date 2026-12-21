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
});

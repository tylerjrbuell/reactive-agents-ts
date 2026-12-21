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
      { name: "airbnb", toolCount: 1, loadToolName: LOAD_MCP_SERVER_TOOL_NAME },
      { name: "notion", toolCount: 2, loadToolName: LOAD_MCP_SERVER_TOOL_NAME },
    ]);

    const state = new McpLazyTurnState();
    state.load("sess-1", "srv-airbnb");
    const loaded = new Set(state.loadedIds("sess-1", db));

    expect(availableLazyServers(db, loaded)).toEqual([
      { name: "notion", toolCount: 2, loadToolName: LOAD_MCP_SERVER_TOOL_NAME },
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
    expect(before).toContain("load_mcp_server({ name: 'notion' })");

    loaded.add("srv-notion");
    const after = String(
      await Effect.runPromise(discover({ query: "notion search pages" })),
    );
    expect(after).not.toContain("Lazy MCP server 'notion'");
  });
});

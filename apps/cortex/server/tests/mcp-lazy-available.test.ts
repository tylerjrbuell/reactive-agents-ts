import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools, setMcpServerEnabled } from "../db/mcp-queries.js";
import {
  availableLazyServers,
  formatMcpCatalogSystemLine,
  LOAD_MCP_SERVER_TOOL_NAME,
  McpLazyTurnState,
} from "../services/mcp-lazy-loader.js";
import { composeChatControlExtensions } from "../services/cortex-chat-extensions.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import type { TestTurn } from "@reactive-agents/llm-provider";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

describe("Item 161: live availableLazyServers wiring in Cortex Chat", () => {
  it("availableLazyServers() sets loadToolName='load_mcp_server' and loadToolParam='server'", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@notionhq/notion-mcp-server"],
    });
    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/search", description: "Search Notion pages" },
      { toolName: "notion/get_page", description: "Read a Notion page" },
    ]);
    insertMcpServer(db, "srv-disabled", {
      name: "slack",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-slack"],
    });
    setMcpServerEnabled(db, "srv-disabled", false);

    const lazy = availableLazyServers(db);
    expect(lazy).toMatchObject([
      {
        name: "notion",
        toolCount: 2,
        loadToolName: LOAD_MCP_SERVER_TOOL_NAME,
        loadToolParam: "server",
      },
    ]);

    // Loaded servers are excluded
    expect(availableLazyServers(db, new Set(["srv-notion"]))).toEqual([]);
    db.close();
  });

  it("discover-tools('notion') and discover-tools('airbnb') surface Call load_mcp_server({ server: '...' }) end-to-end in Cortex Chat", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@notionhq/notion-mcp-server"],
    });
    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/search", description: "Search Notion pages" },
    ]);
    insertMcpServer(db, "srv-airbnb", {
      name: "airbnb",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@openbnb/mcp-server-airbnb"],
    });
    replaceMcpCachedTools(db, "srv-airbnb", [
      { toolName: "airbnb/search", description: "Search Airbnb listings" },
      { toolName: "airbnb/details", description: "Get listing details" },
    ]);

    const testScenario: TestTurn[] = [
      { toolCall: { name: "discover-tools", args: { query: "notion" } } },
      { toolCall: { name: "discover-tools", args: { query: "airbnb" } } },
      { text: "Found both lazy MCP servers." },
    ];

    const svc = new ChatSessionService(db);
    const sessionId = await svc.createSession({
      name: "Lazy MCP discovery test",
      agentConfig: {
        provider: "test",
        toolPosture: "auto",
        rawConfig: { tools: { disclosure: "discover" } },
        traceRuns: false,
        durableRuns: { enabled: false },
        testScenario,
      },
    });

    const events: Array<{ _tag?: string; toolName?: string; result?: unknown; resultPreview?: string }> = [];
    for await (const ev of svc.chatStream(sessionId, "Find tools for notion and airbnb")) {
      events.push(ev as { _tag?: string; toolName?: string; result?: unknown; resultPreview?: string });
    }

    const discoverResults = events
      .filter((e) => e._tag === "ToolCallCompleted" && e.toolName === "discover-tools")
      .map((e) =>
        typeof e.result === "string"
          ? e.result
          : typeof e.resultPreview === "string"
            ? e.resultPreview
            : JSON.stringify(e.result ?? ""),
      );

    expect(discoverResults.length).toBe(2);
    const combined = discoverResults.join("\n");
    expect(combined).toContain("Call load_mcp_server({ server: 'notion' })");
    expect(combined).toContain("Call load_mcp_server({ server: 'airbnb' })");

    await svc.disposeAll();
    db.close();
  }, 15000);

  it("composeChatControlExtensions excludes agentConfig.mcpServerIds from availableLazyServers; the prompt line names every enabled server", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@notionhq/notion-mcp-server"],
    });
    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/search", description: "Search Notion pages" },
    ]);
    insertMcpServer(db, "srv-umami", {
      name: "umami",
      transport: "stdio",
      command: "npx",
      args: ["-y", "umami-mcp"],
    });
    replaceMcpCachedTools(db, "srv-umami", [
      { toolName: "umami/stats", description: "Fetch analytics stats" },
    ]);
    insertMcpServer(db, "srv-airbnb", {
      name: "airbnb",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@openbnb/mcp-server-airbnb"],
    });
    replaceMcpCachedTools(db, "srv-airbnb", [
      { toolName: "airbnb/search", description: "Search Airbnb listings" },
    ]);

    const ext = composeChatControlExtensions({
      sessionId: "sess-configured",
      agentControl: false,
      sessionControl: undefined,
      cortexOps: undefined,
      lazyMcp: {
        db,
        state: new McpLazyTurnState(),
        agentConfig: {
          toolPosture: "auto",
          mcpServerIds: ["srv-notion", "srv-umami"],
        },
      },
    });

    expect(ext.availableLazyServers?.()).toMatchObject([
      {
        name: "airbnb",
        toolCount: 1,
        loadToolName: LOAD_MCP_SERVER_TOOL_NAME,
        loadToolParam: "server",
      },
    ]);
    // Pre-Act Orientation renders the enriched MCP server directory from availableLazyServers;
    // composeChatControlExtensions omits the redundant plain-name paragraph from systemLines.
    expect(ext.systemLines).toEqual([]);
    // Direct callers of formatMcpCatalogSystemLine still get every enabled server by name.
    const catalogLine = formatMcpCatalogSystemLine(db);
    expect(catalogLine).toContain("MCP servers: airbnb, notion, umami.");
    expect(catalogLine).toContain("next turn");

    const loadTool = ext.extraTools.find((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME);
    expect(loadTool?.definition.description).toContain("next turn");
    db.close();
  });
});

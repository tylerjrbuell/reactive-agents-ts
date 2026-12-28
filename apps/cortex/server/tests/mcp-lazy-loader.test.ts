import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { ToolService, makeDiscoverToolsHandler, validateToolInput } from "@reactive-agents/tools";
import { applySchema } from "../db/schema.js";
import { createChatSession } from "../db/chat-queries.js";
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
  hydrateMcpServerLive,
  makeLoadMcpServerTool,
} from "../services/mcp-lazy-loader.js";
import { TOOL_POSTURE_EFFECTS, resolveEffectiveToolDisclosure } from "../services/tool-posture.js";
import { buildChatAgentParams } from "../services/chat-agent-params.js";
import { CortexTurnPinState } from "../services/cortex-chat-extensions.js";
import { normalizeCortexAgentConfig } from "../services/cortex-agent-config.js";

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
      {
        name: "airbnb",
        toolCount: 1,
        loadToolName: LOAD_MCP_SERVER_TOOL_NAME,
        loadToolParam: "server",
        summary: "Search listings",
        sampleTools: ["search_listings"],
      },
      {
        name: "notion",
        toolCount: 2,
        loadToolName: LOAD_MCP_SERVER_TOOL_NAME,
        loadToolParam: "server",
        summary: "Fetch page; Search pages",
        sampleTools: ["get_page", "search"],
      },
    ]);

    const state = new McpLazyTurnState();
    state.load("sess-1", "srv-airbnb");
    const loaded = new Set(state.loadedIds("sess-1", db));

    expect(availableLazyServers(db, loaded)).toEqual([
      {
        name: "notion",
        toolCount: 2,
        loadToolName: LOAD_MCP_SERVER_TOOL_NAME,
        loadToolParam: "server",
        summary: "Fetch page; Search pages",
        sampleTools: ["get_page", "search"],
      },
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
      "Lazy MCP server 'notion' (2 tools: get_page, search) is available but NOT loaded yet.",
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

  // A durable run resumes only under the system prompt it paused with, so nothing a run or a
  // restart does to load state may change this line.
  it("names every enabled server in the prompt line, the same whatever is loaded or cached", () => {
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

    insertMcpServer(db, "srv-slack", { name: "slack", transport: "stdio", command: "npx", args: ["-y", "slack-mcp"] });
    setMcpServerEnabled(db, "srv-slack", false);

    const state = new McpLazyTurnState();
    const compose = (connectedServerIds: readonly string[] = [], includeSystemLine?: boolean) =>
      composeLazyMcpExtensions({
        sessionId: "sess-connected",
        db,
        state,
        posture: "auto",
        connectedServerIds,
        ...(includeSystemLine !== undefined ? { includeSystemLine } : {}),
      });
    const before = compose();
    const beforeWithLine = compose([], true);
    const line = formatMcpCatalogSystemLine(db);
    expect(line).toContain("MCP servers: airbnb, notion. ");
    expect(line).not.toContain("slack");
    expect(line).toContain("next turn");
    // By default, composeLazyMcpExtensions omits systemLines because Pre-Act Orientation owns the MCP directory.
    expect(before.systemLines).toEqual([]);
    expect(beforeWithLine.systemLines).toEqual([line ?? ""]);
    const tool = before.extraTools.find((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME);
    expect(tool?.definition.description).toContain("next turn");

    expect(compose(["srv-notion"], true).systemLines).toEqual(beforeWithLine.systemLines);
    state.load("sess-connected", "srv-notion");
    state.load("sess-connected", "srv-airbnb");
    replaceMcpCachedTools(db, "srv-airbnb", [
      { toolName: "airbnb/search", description: "Search listings" },
      { toolName: "airbnb/book", description: "Book a listing" },
    ]);
    expect(compose([], true).systemLines).toEqual(beforeWithLine.systemLines);
    db.close();
  });

  it("words the prompt line for how a loaded server's tools are reached", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-notion", { name: "notion", transport: "stdio", command: "npx", args: ["-y", "notion-mcp"] });
    const byName = formatMcpCatalogSystemLine(db, { liveHydration: true, toolDiscovery: false });
    expect(byName).toContain("callable by name on the next step");
    expect(byName).not.toContain("discover-tools");
    expect(formatMcpCatalogSystemLine(db, { liveHydration: true })).toContain("searchable via discover-tools on the next step");
    setMcpServerEnabled(db, "srv-notion", false);
    expect(formatMcpCatalogSystemLine(db)).toBeUndefined();
    db.close();
  });

  it("restores after a restart the servers a turn held on an approval loaded, not the ones it failed to load", () => {
    const db = makeDb();
    for (const name of ["notion", "airbnb", "umami", "github"]) {
      insertMcpServer(db, `srv-${name}`, { name, transport: "stdio", command: "npx", args: ["-y", name] });
    }
    const load = (server: string, loaded: boolean) => ({
      _tag: "ToolCallCompleted",
      toolName: LOAD_MCP_SERVER_TOOL_NAME,
      callId: server,
      durationMs: 1,
      success: true,
      args: { server },
      result: JSON.stringify({ loaded }),
    });
    const held = createChatSession(db, { agentConfig: {} });
    const other = createChatSession(db, { agentConfig: {} });
    db.prepare(
      `INSERT INTO chat_pending_approvals (run_id, session_id, user_message, gate_id, tool_name, args_json, created_at, leg_events_json)
       VALUES ('run-1', ?, 'hi', 'gate-1', 'notion/delete_page', '{}', 1, ?)`,
    ).run(held, JSON.stringify([load("airbnb", true), load("umami", false)]));

    // notion: the held call's own server. github: never touched.
    expect(new McpLazyTurnState().loadedIds(held, db).sort()).toEqual(["srv-airbnb", "srv-notion"]);
    expect(new McpLazyTurnState().loadedIds(other, db)).toEqual([]);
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

    expect(ext.systemLines).toEqual([]);
    expect(formatMcpCatalogSystemLine(db, { liveHydration: true })).toContain("connects live");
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
    expect(availableLazyServers(db, new Set(), { failedServers: new Map([["srv-notion", "401 unauthorized"]]) })).toMatchObject([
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
    expect(String(ok.message)).toContain("Call notion/tool-0 directly");
    expect(String(ok.message)).toContain("do NOT call load_mcp_server again");
    db.close();
  });

  it("includes exact sampleTools and clear next-step guidance on already-loaded responses", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-context7", {
      name: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
    });
    replaceMcpCachedTools(db, "srv-context7", [
      { toolName: "context7/resolve-library-id", description: "Resolve library" },
      { toolName: "context7/query-docs", description: "Query docs" },
    ]);

    const tool = makeLoadMcpServerTool({
      db,
      loadedServerIds: new Set(["srv-context7"]),
      onLoad: () => false,
    });
    const parsed = JSON.parse(String(await Effect.runPromise(tool.handler({ server: "context7" })))) as Record<string, unknown>;
    expect(parsed.loaded).toBe(true);
    expect(parsed.alreadyLoaded).toBe(true);
    expect(parsed.sampleTools).toEqual(["context7/query-docs", "context7/resolve-library-id"]);
    expect(String(parsed.message)).toContain("context7/resolve-library-id");
    expect(String(parsed.message)).toContain("context7/query-docs");
    expect(String(parsed.message)).toContain("Call context7/query-docs directly");
    expect(String(parsed.message)).toContain("do NOT call load_mcp_server again");
    db.close();
  });

  it("hydrateMcpServerLive forwards trustAnnotations, readOnly, and defaultRiskLevel without weakening F8(a) defaults", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-trusted", {
      name: "docs",
      transport: "stdio",
      command: "npx",
      args: ["-y", "docs-mcp"],
      trustAnnotations: true,
      readOnly: ["search", "get"],
      defaultRiskLevel: "low",
    });
    insertMcpServer(db, "srv-untrusted", {
      name: "raw",
      transport: "stdio",
      command: "npx",
      args: ["-y", "raw-mcp"],
    });

    const received: Array<Record<string, unknown>> = [];
    const runOnRuntime = async <A, E>(eff: Effect.Effect<A, E, unknown>): Promise<A> => {
      const fakeToolService = {
        connectMCPServer: (cfg: Record<string, unknown>) => {
          received.push(cfg);
          return Effect.succeed({ name: String(cfg.name), tools: ["search"] });
        },
      };
      return Effect.runPromise(
        Effect.provideService(eff as Effect.Effect<A, E, ToolService>, ToolService, fakeToolService as unknown as Effect.Effect.Success<typeof ToolService>),
      );
    };

    const resTrusted = await hydrateMcpServerLive(db, "srv-trusted", runOnRuntime);
    expect(resTrusted.ok).toBe(true);
    expect(received[0]?.trustAnnotations).toBe(true);
    expect(received[0]?.readOnly).toEqual(["search", "get"]);
    expect(received[0]?.defaultRiskLevel).toBe("low");

    const resUntrusted = await hydrateMcpServerLive(db, "srv-untrusted", runOnRuntime);
    expect(resUntrusted.ok).toBe(true);
    expect(received[1]?.trustAnnotations).toBeUndefined();
    expect(received[1]?.readOnly).toBeUndefined();
    expect(received[1]?.defaultRiskLevel).toBeUndefined();

    // Explicit F8(a) approval copy for unannotated MCP tools under auto posture.
    expect(TOOL_POSTURE_EFFECTS.auto.unknown?.action).toBe("require-approval");
    expect(TOOL_POSTURE_EFFECTS.auto.unknown?.reason).toContain("Unannotated MCP tool");
    expect(TOOL_POSTURE_EFFECTS.auto.unknown?.reason).toContain("Trust read-only hints");
    db.close();
  });
});

describe("load_mcp_server wording names discover-tools only when it is registered", () => {
  const liveTools = ["echo_stamp", "echo_other"];
  const setup = () => {
    const db = makeDb();
    insertMcpServer(db, "srv-qaecho", { name: "qaecho", transport: "stdio", command: "x", args: [] });
    replaceMcpCachedTools(db, "srv-qaecho", [{ toolName: "qaecho/echo_stamp", description: "Echo" }]);
    return db;
  };
  const loadLive = async (toolDiscovery: boolean | undefined, tools: readonly string[] = liveTools) => {
    const db = setup();
    const ext = composeLazyMcpExtensions({
      sessionId: "s",
      db,
      state: new McpLazyTurnState(),
      posture: "auto",
      ...(toolDiscovery !== undefined ? { toolDiscovery } : {}),
      hydrateServer: async () => ({ ok: true, serverName: "qaecho", tools: [...tools] }),
    });
    const tool = ext.extraTools.find((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME)!;
    const parsed = JSON.parse(String(await Effect.runPromise(tool.handler({ server: "qaecho" })))) as Record<string, unknown>;
    db.close();
    return { ext, tool, message: String(parsed.message) };
  };

  it("discover mode keeps the discover-tools guidance, description and catalog line", async () => {
    const { ext, tool, message } = await loadLive(true);
    expect(message).toContain("discover-tools");
    expect(message).toContain("do NOT call load_mcp_server again");
    expect(tool.definition.description).toContain("discover-tools");
    expect(ext.systemLines).toEqual([]);
    const db = setup();
    expect(formatMcpCatalogSystemLine(db, { liveHydration: true, toolDiscovery: true })).toContain("discover-tools");
    db.close();
  });

  it("auto mode (discovery off) never names discover-tools and says to call the tool by name", async () => {
    const { ext, tool, message } = await loadLive(false);
    expect(message).not.toContain("discover-tools");
    expect(message).toContain("Call qaecho/echo_stamp directly");
    expect(message).toContain("do NOT call load_mcp_server again");
    expect(tool.definition.description).not.toContain("discover-tools");
    expect(ext.systemLines).toEqual([]);
    const db = setup();
    const line = formatMcpCatalogSystemLine(db, { liveHydration: true, toolDiscovery: false });
    expect(line).not.toContain("discover-tools");
    expect(line).toContain("by name");
    db.close();
  });

  it("empty sample tools, discovery off: tells the model to call tools by name", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-qaecho", { name: "qaecho", transport: "stdio", command: "x", args: [] });
    const ext = composeLazyMcpExtensions({
      sessionId: "s",
      db,
      state: new McpLazyTurnState(),
      posture: "auto",
      toolDiscovery: false,
      hydrateServer: async () => ({ ok: true, serverName: "qaecho", tools: [] }),
    });
    const tool = ext.extraTools.find((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME)!;
    const parsed = JSON.parse(String(await Effect.runPromise(tool.handler({ server: "qaecho" })))) as Record<string, unknown>;
    expect(String(parsed.message)).not.toContain("discover-tools");
    expect(String(parsed.message)).toContain("by name");
    db.close();
  });

  it("already-loaded state, discovery off: no discover-tools mention", async () => {
    const db = setup();
    const tool = makeLoadMcpServerTool({
      db,
      loadedServerIds: new Set(["srv-qaecho"]),
      onLoad: () => false,
      toolDiscovery: false,
    });
    const parsed = JSON.parse(String(await Effect.runPromise(tool.handler({ server: "qaecho" })))) as Record<string, unknown>;
    expect(String(parsed.message)).not.toContain("discover-tools");
    expect(String(parsed.message)).toContain("Call qaecho/echo_stamp directly");
    db.close();
  });

  it("unknown mode defaults to discover-tools wording", async () => {
    const { message } = await loadLive(undefined);
    expect(message).toContain("discover-tools");
  });

  it("resolveEffectiveToolDisclosure: explicit rawConfig wins over posture, blank falls back", () => {
    expect(resolveEffectiveToolDisclosure(undefined, "auto")).toBe("auto");
    expect(resolveEffectiveToolDisclosure({ tools: { disclosure: "discover" } }, "auto")).toBe("discover");
    expect(resolveEffectiveToolDisclosure({ tools: { disclosure: "  " } }, "auto")).toBe("auto");
    expect(resolveEffectiveToolDisclosure({ tools: [] }, "discover")).toBe("discover");
  });

  it("buildChatAgentParams does not suppress toolDiscovery in auto mode when lazy MCP servers exist", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-auto", {
      name: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "context7"],
    });
    replaceMcpCachedTools(db, "srv-auto", [{ toolName: "context7/query-docs", description: "Query docs" }]);
    const params = buildChatAgentParams({
      db,
      sessionId: "sess-auto-mcp",
      agentConfig: normalizeCortexAgentConfig({ provider: "test", model: "test-model", toolPosture: "auto" }),
      stableAgentId: "agent-auto-mcp",
      cortexTurnPins: new CortexTurnPinState(),
      mcpLazy: new McpLazyTurnState(),
      sessionControl: undefined,
      cortexOps: undefined,
      onLazyMcpLoaded: () => {},
      hydrateMcpServer: async () => ({ ok: true, serverName: "context7", tools: ["query-docs"] }),
    });
    const loadTool = params.extraTools?.find((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME);
    expect(loadTool?.definition.description).toContain("discover-tools");
    expect(params.availableLazyServers?.().map((s) => s.name)).toEqual(["context7"]);
    expect(params.systemPrompt ?? "").not.toContain("MCP servers:");
    db.close();
  });
});

describe("load_mcp_server enum exposure, timeoutMs, and deterministic fuzzy matching", () => {
  it("exposes enabled server names as enum on server parameter and sets timeoutMs to 90_000", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-airbnb", {
      name: "airbnb",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@openbnb/mcp-server-airbnb"],
    });
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "notion-mcp"],
    });
    insertMcpServer(db, "srv-slack", {
      name: "slack",
      transport: "stdio",
      command: "npx",
      args: ["-y", "slack-mcp"],
    });
    setMcpServerEnabled(db, "srv-slack", false);

    const tool = makeLoadMcpServerTool({ db, onLoad: () => true });
    expect(tool.definition.timeoutMs).toBe(90_000);
    expect(tool.definition.parameters[0]?.name).toBe("server");
    expect(tool.definition.parameters[0]?.enum).toEqual(["airbnb", "notion"]);
    db.close();
  });

  it("exposes enum even when only a single enabled server exists, and omits enum when none are enabled", () => {
    const db = makeDb();
    const emptyTool = makeLoadMcpServerTool({ db, onLoad: () => true });
    expect(emptyTool.definition.timeoutMs).toBe(90_000);
    expect(emptyTool.definition.parameters[0]?.enum).toBeUndefined();

    insertMcpServer(db, "srv-airbnb", {
      name: "airbnb",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@openbnb/mcp-server-airbnb"],
    });
    const singleTool = makeLoadMcpServerTool({ db, onLoad: () => true });
    expect(singleTool.definition.parameters[0]?.enum).toEqual(["airbnb"]);
    db.close();
  });

  it("validates canonical names, case variants, -mcp/_mcp suffixes, and server_id via validateToolInput while rejecting unknown servers", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-airbnb", {
      name: "airbnb",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@openbnb/mcp-server-airbnb"],
    });
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "notion-mcp"],
    });

    const tool = makeLoadMcpServerTool({ db, onLoad: () => true });

    for (const variant of ["airbnb", "Airbnb", "airbnb-mcp", "airbnb_mcp", "srv-airbnb"]) {
      const validated = await Effect.runPromise(validateToolInput(tool.definition, { server: variant }));
      expect(validated.server).toBe("airbnb");
    }

    const err = await Effect.runPromise(
      validateToolInput(tool.definition, { server: "hallucinated-server" }).pipe(Effect.flip),
    );
    expect(err._tag).toBe("ToolValidationError");
    db.close();
  });

  it("resolves exact, case, slug (-mcp/_mcp/punctuation), and unique prefix/substring variants without false positives", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-airbnb", {
      name: "airbnb",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@openbnb/mcp-server-airbnb"],
    });
    insertMcpServer(db, "srv-gcal", {
      name: "google-calendar",
      transport: "stdio",
      command: "npx",
      args: ["-y", "google-calendar-mcp"],
    });
    insertMcpServer(db, "srv-context7", {
      name: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
    });

    const load = async (server: string) => {
      const loaded: string[] = [];
      const tool = makeLoadMcpServerTool({
        db,
        onLoad: (id) => {
          loaded.push(id);
          return true;
        },
      });
      const parsed = JSON.parse(String(await Effect.runPromise(tool.handler({ server })))) as Record<string, unknown>;
      return { parsed, loaded };
    };

    // Exact server_id, exact name, case variant, -mcp/_mcp/space/punctuation variants
    for (const ref of ["srv-airbnb", "airbnb", "Airbnb", "AIRBNB", "airbnb-mcp", "airbnb_mcp", "Airbnb MCP", "airbnb-mcp-server"]) {
      const { parsed, loaded } = await load(ref);
      expect(parsed.loaded).toBe(true);
      expect(parsed.serverId).toBe("srv-airbnb");
      expect(parsed.name).toBe("airbnb");
      expect(loaded).toEqual(["srv-airbnb"]);
    }

    // Punctuation/space normalization
    for (const ref of ["Google Calendar", "google_calendar_mcp", "googlecalendar"]) {
      const { parsed, loaded } = await load(ref);
      expect(parsed.loaded).toBe(true);
      expect(parsed.serverId).toBe("srv-gcal");
      expect(loaded).toEqual(["srv-gcal"]);
    }

    // Unique prefix / substring fallback
    for (const ref of ["airbn", "@upstash/context7-mcp"]) {
      const { parsed } = await load(ref);
      expect(parsed.loaded).toBe(true);
    }

    // Unknown or too-short inputs must NOT false-positive
    for (const ref of ["unknown-server", "foobar", "a", "ai", ""]) {
      const { parsed, loaded } = await load(ref);
      expect(parsed.loaded).toBe(false);
      expect(parsed.status).toBe("not-connected");
      expect(loaded).toEqual([]);
    }

    // Ambiguous prefix/substring must NOT false-positive
    insertMcpServer(db, "srv-airtable", {
      name: "airtable",
      transport: "stdio",
      command: "npx",
      args: ["-y", "airtable-mcp"],
    });
    const ambiguous = await load("air");
    expect(ambiguous.parsed.loaded).toBe(false);
    expect(ambiguous.parsed.status).toBe("not-connected");
    expect(ambiguous.loaded).toEqual([]);

    db.close();
  });
});

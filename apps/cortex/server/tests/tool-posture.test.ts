import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { Schema } from "effect";
import {
  MUTATING_BUILTIN_TOOLS,
  ToolPostureSchema,
  applyDefaultChatPosture,
  buildToolCatalogSummary,
  buildToolPosturePolicy,
  isMutatingToolName,
  parseToolPosture,
  postureFromAutonomicPolicy,
  resolveToolPosture,
  autonomicAutonomyForPosture,
} from "../services/tool-posture.js";
import { makeToolPolicyGate } from "@reactive-agents/tools";
import { AUTONOMICS_TOOL_NAMES } from "../services/autonomics-chat-tools.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";
import { cortexAgentBuilder } from "../services/build-cortex-agent.js";
import { chatPostureParams, chatToolParams, resolveEnableTools } from "../services/chat-tool-params.js";
import {
  LOAD_MCP_SERVER_TOOL_NAME,
  McpLazyTurnState,
  buildMcpServerCatalog,
  composeLazyMcpExtensions,
} from "../services/mcp-lazy-loader.js";
import { appendChatTurn, createChatSession } from "../db/chat-queries.js";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools, setMcpServerEnabled } from "../db/mcp-queries.js";
import { insertLabCustomTool } from "../db/lab-custom-tools-queries.js";
import { createAutonomic, listAutonomics, updateAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { normalizeCortexAgentConfig } from "../services/cortex-agent-config.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

function makeGateway(): AutonomicsGateway {
  return {
    listProcesses: () => [],
    startProcess: () => {},
    stopProcess: () => {},
    agentRemoved: () => {},
    triggerNow: async () => ({ runId: "run-1", agentId: "a" }),
  };
}

describe("tool-posture schema & parsing", () => {
  it("accepts only auto, read-only, explicit", () => {
    const decode = Schema.decodeUnknownSync(ToolPostureSchema);
    expect(decode("auto")).toBe("auto");
    expect(decode("read-only")).toBe("read-only");
    expect(decode("explicit")).toBe("explicit");
    expect(() => decode("yolo")).toThrow();

    expect(parseToolPosture("auto")).toBe("auto");
    expect(parseToolPosture("read-only")).toBe("read-only");
    expect(parseToolPosture("explicit")).toBe("explicit");
    expect(parseToolPosture("invalid")).toBeUndefined();
    expect(parseToolPosture(undefined)).toBeUndefined();
  });

  it("defaults new Cortex chats to auto while preserving legacy configs", () => {
    expect(applyDefaultChatPosture({ provider: "test" })).toMatchObject({
      provider: "test",
      toolPosture: "auto",
    });

    // Already explicitly set posture is preserved
    expect(applyDefaultChatPosture({ provider: "test", toolPosture: "read-only" }).toolPosture).toBe("read-only");
    expect(applyDefaultChatPosture({ provider: "test", toolPosture: "explicit" }).toolPosture).toBe("explicit");

    // Legacy configs with explicit enableTools:false or explicit tool selections stay explicit
    expect(applyDefaultChatPosture({ provider: "test", enableTools: false }).toolPosture).toBe("explicit");
    expect(applyDefaultChatPosture({ provider: "test", tools: ["file-read"] }).toolPosture).toBe("explicit");
    expect(applyDefaultChatPosture({ provider: "test", terminalTools: true }).toolPosture).toBe("explicit");
    expect(applyDefaultChatPosture({ provider: "test", mcpServerIds: ["srv-1"] }).toolPosture).toBe("explicit");

    // Existing saved records without toolPosture resolve gracefully to explicit
    expect(resolveToolPosture({ provider: "test" })).toBe("explicit");
    expect(resolveToolPosture({ provider: "test", tools: ["file-read"] })).toBe("explicit");
    expect(resolveToolPosture({ provider: "test", toolPosture: "auto" })).toBe("auto");
    expect(resolveToolPosture({ provider: "test", toolPosture: "read-only" })).toBe("read-only");
  });

  it("preserves toolPosture through normalizeCortexAgentConfig", () => {
    expect(normalizeCortexAgentConfig({ provider: "test", toolPosture: "auto" }).toolPosture).toBe("auto");
    expect(normalizeCortexAgentConfig({ provider: "test", toolPosture: "read-only" }).toolPosture).toBe("read-only");
    expect(normalizeCortexAgentConfig({ provider: "test", toolPosture: "explicit" }).toolPosture).toBe("explicit");
    expect(normalizeCortexAgentConfig({ provider: "test", toolPosture: "bogus" }).toolPosture).toBeUndefined();
  });
});

describe("mutation classification & ToolPolicyGate enforcement", () => {
  it("classifies read vs mutating tools accurately", () => {
    expect(isMutatingToolName("file-read")).toBe(false);
    expect(isMutatingToolName("web-search")).toBe(false);
    expect(isMutatingToolName("http-get")).toBe(false);
    expect(isMutatingToolName("find")).toBe(false);
    expect(isMutatingToolName("grep")).toBe(false);
    expect(isMutatingToolName("discover-tools")).toBe(false);
    expect(isMutatingToolName("activate-skill")).toBe(false);

    expect(isMutatingToolName("file-write")).toBe(true);
    expect(isMutatingToolName("file-edit")).toBe(true);
    expect(isMutatingToolName("shell-execute")).toBe(true);
    expect(isMutatingToolName("code-execute")).toBe(true);
    expect(isMutatingToolName("docker-execute")).toBe(true);
    expect(isMutatingToolName("delete_record")).toBe(true);
    expect(isMutatingToolName("github__delete_issue")).toBe(true);
    expect(isMutatingToolName("write_file")).toBe(true);
    expect(isMutatingToolName("custom-safe-tool", true)).toBe(true);
  });

  it("classifies every tool in AUTONOMICS_TOOL_NAMES and preserves read-only desk tools (F3)", async () => {
    const readOnlyAutonomics = [
      "list_autonomics",
      "simulate_autonomic_trigger",
      "list_triggers",
      "simulate_trigger",
      "list_connector_resources",
      "list_fleet_bots",
      "get_bot_team",
      "list_workers",
      "memory_graph",
    ] as const;
    const readOnlySet = new Set<string>(readOnlyAutonomics);
    const mutatingAutonomics = AUTONOMICS_TOOL_NAMES.filter((name) => !readOnlySet.has(name));

    expect(mutatingAutonomics.length + readOnlyAutonomics.length).toBe(AUTONOMICS_TOOL_NAMES.length);

    const policy = buildToolPosturePolicy("read-only");
    expect(policy?.tools).toBeDefined();
    const gate = await Effect.runPromise(makeToolPolicyGate(policy!.tools!));

    for (const name of mutatingAutonomics) {
      expect(isMutatingToolName(name)).toBe(true);
      const res = await Effect.runPromise(
        gate.evaluate({ toolName: name, riskLevel: undefined, requiresApproval: false, arguments: {}, agentId: "a", sessionId: "s" }),
      );
      expect(res.decision).toBe("deny");
    }

    for (const name of readOnlyAutonomics) {
      expect(isMutatingToolName(name)).toBe(false);
      const res = await Effect.runPromise(
        gate.evaluate({ toolName: name, riskLevel: "low", requiresApproval: false, arguments: {}, agentId: "a", sessionId: "s" }),
      );
      expect(res.decision).toBe("allow");
    }

    for (const deskReadOnly of [
      "list_runs",
      "get_run_summary",
      "list_inbox_items",
      "list_mcp_servers",
      "get_cortex_settings_summary",
      "get_model_calibration",
    ]) {
      expect(isMutatingToolName(deskReadOnly)).toBe(false);
    }
  });

  it("read-only denies mutations fail-closed with non-looping feedback via ToolPolicyGate", async () => {
    const policy = buildToolPosturePolicy("read-only");
    expect(policy?.tools).toBeDefined();
    const gate = await Effect.runPromise(makeToolPolicyGate(policy!.tools!));

    const readRes = await Effect.runPromise(
      gate.evaluate({ toolName: "file-read", riskLevel: "low", requiresApproval: false, arguments: {}, agentId: "a", sessionId: "s" }),
    );
    expect(readRes.decision).toBe("allow");

    const writeRes = await Effect.runPromise(
      gate.evaluate({ toolName: "file-write", riskLevel: "high", requiresApproval: true, arguments: {}, agentId: "a", sessionId: "s" }),
    );
    expect(writeRes.decision).toBe("deny");
    expect(writeRes.reason).toContain("read-only");
    expect(writeRes.reason?.toLowerCase()).toContain("do not retry");

    const shellRes = await Effect.runPromise(
      gate.evaluate({ toolName: "shell-execute", riskLevel: "high", requiresApproval: true, arguments: {}, agentId: "a", sessionId: "s" }),
    );
    expect(shellRes.decision).toBe("deny");

    const mcpDelete = await Effect.runPromise(
      gate.evaluate({ toolName: "mcp__delete_issue", riskLevel: undefined, requiresApproval: false, arguments: {}, agentId: "a", sessionId: "s" }),
    );
    expect(mcpDelete.decision).toBe("deny");
  });

  it("auto allows reads and gates mutations with require-approval fail-closed", async () => {
    const policy = buildToolPosturePolicy("auto");
    expect(policy?.tools).toBeDefined();
    const gate = await Effect.runPromise(makeToolPolicyGate(policy!.tools!));

    const readRes = await Effect.runPromise(
      gate.evaluate({ toolName: "web-search", riskLevel: "low", requiresApproval: false, arguments: {}, agentId: "a", sessionId: "s" }),
    );
    expect(readRes.decision).toBe("allow");

    const discoverRes = await Effect.runPromise(
      gate.evaluate({ toolName: "discover-tools", riskLevel: "low", requiresApproval: false, arguments: {}, agentId: "a", sessionId: "s" }),
    );
    expect(discoverRes.decision).toBe("allow");

    const writeRes = await Effect.runPromise(
      gate.evaluate({ toolName: "file-write", riskLevel: "high", requiresApproval: true, arguments: {}, agentId: "a", sessionId: "s" }),
    );
    expect(writeRes.decision).toBe("require-approval");

    const deleteRes = await Effect.runPromise(
      gate.evaluate({ toolName: "delete_user", riskLevel: undefined, requiresApproval: false, arguments: {}, agentId: "a", sessionId: "s" }),
    );
    expect(deleteRes.decision).toBe("require-approval");
  });

  it("explicit returns undefined ToolPolicyGate so today's approvalPolicy behavior is untouched", () => {
    expect(buildToolPosturePolicy("explicit")).toBeUndefined();
  });
});

describe("chat posture resolution & progressive disclosure", () => {
  it("resolveEnableTools returns true for auto and read-only even with empty tools[]", () => {
    expect(resolveEnableTools({ toolPosture: "auto" })).toBe(true);
    expect(resolveEnableTools({ toolPosture: "read-only" })).toBe(true);
    expect(resolveEnableTools({ toolPosture: "explicit" })).toBe(false);
    expect(resolveEnableTools({ toolPosture: "explicit", tools: ["file-read"] })).toBe(true);
    expect(resolveEnableTools({})).toBe(false);
  });

  it("auto and read-only use compact catalog disclosure ('discover') and never dump full schemas", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-docs", {
      name: "docs",
      transport: "stdio",
      command: "echo",
      args: [],
    });
    replaceMcpCachedTools(db, "srv-docs", [
      { toolName: "docs/search", description: "Search docs" },
      { toolName: "docs/delete_page", description: "Delete page" },
    ]);

    const autoParams = chatPostureParams({ provider: "test", toolPosture: "auto" }, db);
    expect(autoParams.posture).toBe("auto");
    expect(autoParams.disclosure).toBe("discover");
    expect(autoParams.toolPolicy?.tools).toBeDefined();
    expect(autoParams.mergedTools).toContain("file-read");
    expect(autoParams.mergedTools).toContain("discover-tools");
    expect(autoParams.mergedTools).toContain("activate-skill");
    expect(autoParams.mergedTools).toContain(LOAD_MCP_SERVER_TOOL_NAME);
    // Lazy MCP: do NOT eagerly connect or dump cached MCP tool schemas at build time.
    expect(autoParams.mcpConfigs.length).toBe(0);
    expect(autoParams.mergedTools).not.toContain("docs/search");
    expect(autoParams.mergedTools).not.toContain("docs/delete_page");
    expect(autoParams.approvalPolicy).toEqual({ mode: "detach" });

    const roParams = chatPostureParams({ provider: "test", toolPosture: "read-only" }, db);
    expect(roParams.posture).toBe("read-only");
    expect(roParams.disclosure).toBe("discover");
    expect(roParams.toolPolicy?.tools).toBeDefined();
    expect(roParams.mergedTools).toContain("file-read");
    expect(roParams.mergedTools).toContain(LOAD_MCP_SERVER_TOOL_NAME);
    expect(roParams.mergedTools).not.toContain("file-write");
    expect(roParams.mergedTools).not.toContain("file-edit");
    expect(roParams.mergedTools).not.toContain("shell-execute");
    expect(roParams.mergedTools).not.toContain("docs/search");
    expect(roParams.mergedTools).not.toContain("docs/delete_page");
    expect(roParams.mcpConfigs.length).toBe(0);
  });

  it("lazy MCP connects only explicitly selected or on-demand pulled servers", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-notion", { name: "notion", transport: "stdio", command: "echo", args: ["notion"] });
    insertMcpServer(db, "srv-umami", { name: "umami", transport: "stdio", command: "echo", args: ["umami"] });
    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/search", description: "Search pages" },
      { toolName: "notion/delete_page", description: "Delete page" },
    ]);
    replaceMcpCachedTools(db, "srv-umami", [
      { toolName: "umami/get_stats", description: "Read stats" },
    ]);

    // Catalog exposes lightweight counts with no connection.
    const catalog = buildMcpServerCatalog(db);
    expect(catalog.map((s) => ({ name: s.name, toolCount: s.toolCount }))).toEqual([
      { name: "notion", toolCount: 2 },
      { name: "umami", toolCount: 1 },
    ]);

    // auto posture with zero pulls connects nothing.
    const idleParams = chatPostureParams({ provider: "test", toolPosture: "auto" }, db);
    expect(idleParams.mcpConfigs).toEqual([]);

    // explicit mcpServerIds connects only the requested server in both explicit and auto modes.
    const expParams = chatPostureParams(
      { provider: "test", toolPosture: "explicit", mcpServerIds: ["srv-umami"] },
      db,
    );
    expect(expParams.mcpConfigs.map((c) => c.name)).toEqual(["umami"]);

    const autoPinned = chatPostureParams(
      { provider: "test", toolPosture: "auto", mcpServerIds: ["srv-umami"] },
      db,
    );
    expect(autoPinned.mcpConfigs.map((c) => c.name)).toEqual(["umami"]);
    expect(autoPinned.mergedTools).toContain("umami/get_stats");
    expect(autoPinned.mergedTools).not.toContain("notion/search");

    // On-demand pull via load_mcp_server connects only the requested server.
    const lazyState = new McpLazyTurnState();
    let evicted = 0;
    const ext = composeLazyMcpExtensions({
      sessionId: "sess-lazy",
      db,
      state: lazyState,
      posture: "auto",
      onLoaded: () => { evicted += 1; },
    });
    expect(ext.extraTools.map((t) => t.definition.name)).toEqual([LOAD_MCP_SERVER_TOOL_NAME]);
    expect(ext.systemLines[0]).toContain("notion (2 tools)");
    expect(ext.systemLines[0]).toContain("umami (1 tools)");

    const pullRes = JSON.parse(
      String(await Effect.runPromise(ext.extraTools[0]!.handler({ server: "notion" }))),
    ) as { loaded: boolean; serverId: string; name: string; toolCount: number; tools: Array<{ name: string }> };
    expect(pullRes.loaded).toBe(true);
    expect(pullRes.serverId).toBe("srv-notion");
    expect(pullRes.toolCount).toBe(2);
    expect(evicted).toBe(1);
    expect(lazyState.connectedSummary(db)).toEqual({ servers: 1, tools: 2 });

    const afterPull = chatPostureParams(
      { provider: "test", toolPosture: "auto" },
      db,
      { activeMcpServerIds: lazyState.loadedIds("sess-lazy", db) },
    );
    expect(afterPull.mcpConfigs.map((c) => c.name)).toEqual(["notion"]);
    expect(afterPull.mergedTools).toContain("notion/search");
    expect(afterPull.mergedTools).not.toContain("umami/get_stats");

    // Read-only still omits mutating tools even after pulling a server on demand.
    const roAfterPull = chatPostureParams(
      { provider: "test", toolPosture: "read-only" },
      db,
      { activeMcpServerIds: lazyState.loadedIds("sess-lazy", db) },
    );
    expect(roAfterPull.mcpConfigs.map((c) => c.name)).toEqual(["notion"]);
    expect(roAfterPull.mergedTools).toContain("notion/search");
    expect(roAfterPull.mergedTools).not.toContain("notion/delete_page");

    // Rehydrates from persisted session history after simulated restart (fresh McpLazyTurnState).
    const sid = await createChatSession(db, { agentConfig: { provider: "test", toolPosture: "auto" } });
    appendChatTurn(db, {
      sessionId: sid,
      role: "assistant",
      content: "Fetched stats",
      tokensUsed: 10,
      toolsUsed: ["umami/get_stats"],
    });
    const restarted = new McpLazyTurnState();
    expect(restarted.loadedIds(sid, db)).toEqual(["srv-umami"]);
  });

  it("explicit preserves exact checked allowlist parity", () => {
    const db = makeDb();
    const expParams = chatPostureParams(
      { provider: "test", toolPosture: "explicit", tools: ["file-read", "web-search"] },
      db,
    );
    expect(expParams.posture).toBe("explicit");
    expect(expParams.disclosure).toBeUndefined();
    expect(expParams.toolPolicy).toBeUndefined();
    expect(expParams.mergedTools).toEqual(["file-read", "web-search"]);
  });

  it("new ChatSessionService session defaults to auto posture and builds with discover disclosure", async () => {
    const db = makeDb();
    const svc = new ChatSessionService(db);
    const sid = await svc.createSession({ agentConfig: { provider: "test", model: "test-model" } });
    const cfg = svc.sessionConfig(sid);
    expect(cfg?.toolPosture).toBe("auto");

    const builderAccess = svc as unknown as {
      buildChatAgentParams(
        sessionId: string,
        agentConfig: Record<string, unknown>,
        stableAgentId: string | undefined,
      ): ReturnType<typeof cortexParamsToAgentConfig> extends never ? never : import("../services/build-cortex-agent.js").BuildCortexAgentParams;
    };
    const params = builderAccess.buildChatAgentParams(sid, normalizeCortexAgentConfig(cfg!), undefined);
    expect(params.toolPolicy?.tools).toBeDefined();
    expect(params.rawConfig).toMatchObject({ tools: { disclosure: "discover" } });
    const agentConfig = cortexParamsToAgentConfig(params);
    expect(agentConfig.tools?.disclosure).toBe("discover");

    const builder = await cortexAgentBuilder(params);
    expect(builder).toBeDefined();
  });
});

describe("buildToolCatalogSummary", () => {
  it("reports real live reachable, read-only, mutating, MCP, and custom counts", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-1", {
      name: "srv1",
      transport: "stdio",
      command: "echo",
      args: [],
    });
    insertMcpServer(db, "srv-off", {
      name: "off",
      transport: "stdio",
      command: "echo",
      args: [],
    });
    setMcpServerEnabled(db, "srv-off", false);
    replaceMcpCachedTools(db, "srv-1", [
      { toolName: "srv1/list_items", description: "List items" },
      { toolName: "srv1/delete_item", description: "Delete item" },
    ]);
    replaceMcpCachedTools(db, "srv-off", [
      { toolName: "off/hidden", description: "Disabled" },
    ]);
    insertLabCustomTool(db, { name: "custom-inspect", description: "Read only", parametersJson: "[]" });

    const summary = buildToolCatalogSummary(db);
    expect(summary.mcpServers).toBe(1);
    expect(summary.mcpTools).toBe(2);
    expect(summary.mcpServersAvailable).toBe(1);
    expect(summary.mcpToolsCached).toBe(2);
    expect(summary.mcpServersConnected).toBe(0);
    expect(summary.mcpToolsActive).toBe(0);
    expect(summary.reachableTools).toBe(summary.readOnlyTools + summary.mutatingTools);
    expect(summary.reachableTools).toBeGreaterThan(5);
    expect(summary.readOnlyTools).toBeGreaterThan(0);
    expect(summary.mutatingTools).toBeGreaterThan(0);
    expect(summary.disclosure).toBe("discover");

    const activeSummary = buildToolCatalogSummary(db, 0, { servers: 1, tools: 2 });
    expect(activeSummary.mcpServersConnected).toBe(1);
    expect(activeSummary.mcpToolsActive).toBe(2);
  });
});

describe("autonomics toolPosture integration", () => {
  it("maps toolPosture cleanly to BotHomeAutonomy and persists on create/update", async () => {
    const db = makeDb();
    const gw = makeGateway();

    const autoAutonomy = autonomicAutonomyForPosture("auto");
    expect(autoAutonomy.defaultAction).toBe("allow");
    expect(autoAutonomy.tools?.requireApproval).toContain("file-write");

    const roAutonomy = autonomicAutonomyForPosture("read-only");
    expect(roAutonomy.defaultAction).toBe("allow");
    expect(roAutonomy.tools?.deny).toContain("file-write");
    expect(roAutonomy.tools?.deny).toContain("shell-execute");

    const created = await createAutonomic(db, gw, {
      id: "triage-bot",
      name: "Triage Bot",
      provider: "test",
      toolPosture: "auto",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.entry.toolPosture).toBe("auto");

    const updated = await updateAutonomic(db, gw, "triage-bot", { toolPosture: "read-only" });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.entry.toolPosture).toBe("read-only");
    expect(updated.entry.policySummary?.deniedTools).toContain("file-write");

    const listed = await listAutonomics(db, gw);
    expect(listed.autonomics[0]?.toolPosture).toBe("read-only");

    expect(postureFromAutonomicPolicy(updated.entry.policySummary)).toBe("read-only");
  });

  it("strips spawn-agent and dynamicSubAgents on read-only Orchestrator surfaces (QA Cycle 3 Item 261)", async () => {
    expect(MUTATING_BUILTIN_TOOLS).toContain("spawn-agent");
    expect(MUTATING_BUILTIN_TOOLS).toContain("spawn-agents");
    expect(isMutatingToolName("spawn-agent")).toBe(true);
    expect(isMutatingToolName("spawn-agents")).toBe(true);

    const policy = buildToolPosturePolicy("read-only");
    const gate = await Effect.runPromise(makeToolPolicyGate(policy!.tools!));
    const spawnRes = await Effect.runPromise(
      gate.evaluate({ toolName: "spawn-agent", riskLevel: "high", requiresApproval: false, arguments: {}, agentId: "a", sessionId: "s" }),
    );
    expect(spawnRes.decision).toBe("deny");

    // chatToolParams suppresses dynamicSubAgents in read-only, preserves in auto & explicit
    const roToolParams = chatToolParams(
      { provider: "test", toolPosture: "read-only", dynamicSubAgents: { enabled: true } },
      true,
      [],
    );
    expect(roToolParams.dynamicSubAgents).toBeUndefined();

    const autoToolParams = chatToolParams(
      { provider: "test", toolPosture: "auto", dynamicSubAgents: { enabled: true } },
      true,
      [],
    );
    expect(autoToolParams.dynamicSubAgents).toEqual({ enabled: true });

    // Full Orchestrator Home Chat build under read-only exposes 0 mutating/spawning tools
    const db = makeDb();
    const svc = new ChatSessionService(db);
    svc.attachAutonomicsControl({ db, gateway: makeGateway() });
    try {
      const sid = await svc.createSession({
        agentConfig: {
          provider: "test",
          model: "test-model",
          toolPosture: "read-only",
          isBotHomeChat: true,
          botRole: "orchestrator",
          botId: "orch-ro",
          dynamicSubAgents: { enabled: true },
          traceRuns: false,
        },
      });
      const cfg = svc.sessionConfig(sid)!;
      const builderAccess = svc as unknown as {
        buildChatAgentParams(
          sessionId: string,
          agentConfig: Record<string, unknown>,
          stableAgentId: string | undefined,
        ): import("../services/build-cortex-agent.js").BuildCortexAgentParams;
      };
      const params = builderAccess.buildChatAgentParams(sid, normalizeCortexAgentConfig(cfg), "orch-ro");
      expect(params.dynamicSubAgents).toBeUndefined();
      const agentConfig = cortexParamsToAgentConfig(params);
      expect(agentConfig.dynamicSubAgents).toBeUndefined();
      const allowed = agentConfig.tools?.allowedTools ?? [];
      expect(allowed).not.toContain("spawn-agent");
      expect(allowed).not.toContain("spawn-agents");
      expect(allowed).not.toContain("manage-agents");
      expect(allowed.filter((t) => isMutatingToolName(t))).toEqual([]);
      expect((params.extraTools ?? []).map((t) => t.definition.name).filter((n) => isMutatingToolName(n))).toEqual([]);
    } finally {
      await svc.disposeAll();
    }
  });
});

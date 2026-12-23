import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, Layer, Schema } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import {
  ToolService,
  ToolServiceLive,
  makeToolPolicyGate,
  resolveToolEffect,
  toolEffect,
  type ToolEffect,
} from "@reactive-agents/tools";
import {
  TOOL_POSTURE_EFFECTS,
  ToolPostureSchema,
  applyDefaultChatPosture,
  autonomicAutonomyForPosture,
  buildToolCatalogSummary,
  buildToolPosturePolicy,
  parseToolPosture,
  postureFromAutonomicPolicy,
  resolveToolPosture,
} from "../services/tool-posture.js";
import { makeAutonomicsChatTools } from "../services/autonomics-chat-tools.js";
import { makeDeskChatTools } from "../services/cortex-desk-chat-tools.js";
import { DESK_SKILL_PACK_NAMES } from "../services/cortex-desk-skills.js";
import { makeLoadMcpServerTool, LOAD_MCP_SERVER_TOOL_NAME, McpLazyTurnState, buildMcpServerCatalog, composeLazyMcpExtensions } from "../services/mcp-lazy-loader.js";
import { makeSessionControlTool } from "../services/session-control-tool.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";
import { cortexAgentBuilder } from "../services/build-cortex-agent.js";
import { chatPostureParams, chatToolParams, resolveEnableTools } from "../services/chat-tool-params.js";
import { appendChatTurn, createChatSession } from "../db/chat-queries.js";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools, setMcpServerEnabled } from "../db/mcp-queries.js";
import { insertLabCustomTool } from "../db/lab-custom-tools-queries.js";
import { createAutonomic, listAutonomics, updateAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { normalizeCortexAgentConfig } from "../services/cortex-agent-config.js";
import type { SessionControlPort } from "../services/chat-proposal-service.js";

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

const makeReq = (toolName: string, effect: ToolEffect) => ({
  toolName,
  riskLevel: "low" as const,
  requiresApproval: false,
  arguments: {},
  agentId: "a",
  sessionId: "s",
  effect,
});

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

    expect(applyDefaultChatPosture({ provider: "test", toolPosture: "read-only" }).toolPosture).toBe("read-only");
    expect(applyDefaultChatPosture({ provider: "test", toolPosture: "explicit" }).toolPosture).toBe("explicit");

    expect(applyDefaultChatPosture({ provider: "test", enableTools: false }).toolPosture).toBe("explicit");
    expect(applyDefaultChatPosture({ provider: "test", tools: ["file-read"] }).toolPosture).toBe("explicit");
    expect(applyDefaultChatPosture({ provider: "test", terminalTools: true }).toolPosture).toBe("explicit");
    expect(applyDefaultChatPosture({ provider: "test", mcpServerIds: ["srv-1"] }).toolPosture).toBe("explicit");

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

describe("4-row ToolEffect posture matrix & F8(a) fail-closed MCP", () => {
  it("read-only: allows read; denies write, destructive, unknown (including MCP destructiveHint & unannotated)", async () => {
    const policy = buildToolPosturePolicy("read-only");
    expect(policy.tools?.rules).toBeUndefined();
    expect(policy.tools?.effects).toEqual(TOOL_POSTURE_EFFECTS["read-only"]);
    const gate = await Effect.runPromise(makeToolPolicyGate(policy.tools!));

    const readRes = await Effect.runPromise(gate.evaluate(makeReq("file-read", "read")));
    expect(readRes.decision).toBe("allow");

    for (const [name, effect] of [
      ["file-write", "write"],
      ["shell-execute", "write"],
      ["mcp/wipe_db", "destructive"],
      ["mcp/unannotated_tool", "unknown"],
    ] as const) {
      const res = await Effect.runPromise(gate.evaluate(makeReq(name, effect)));
      expect(res.decision).toBe("deny");
      expect(res.reason).toContain("read-only");
      expect(res.reason?.toLowerCase()).toContain("do not retry");
    }

    // Even a benign-looking name fails closed if its effect is unknown (zero name-guessing).
    const benignUnknown = await Effect.runPromise(gate.evaluate(makeReq("get_secret_but_unannotated", "unknown")));
    expect(benignUnknown.decision).toBe("deny");
  });

  it("auto: allows read; requires approval for file-write/file-edit, destructive, and unannotated MCP (F8a); allows trusted readOnlyHint MCP", async () => {
    const policy = buildToolPosturePolicy("auto");
    expect(policy.tools?.effects).toEqual(TOOL_POSTURE_EFFECTS.auto);
    const gate = await Effect.runPromise(makeToolPolicyGate(policy.tools!));

    // Read tools allowed directly.
    expect((await Effect.runPromise(gate.evaluate(makeReq("web-search", "read")))).decision).toBe("allow");
    expect((await Effect.runPromise(gate.evaluate(makeReq("discover-tools", "read")))).decision).toBe("allow");

    // Non-approval Cortex write tools (e.g. create_autonomic) are allowed in auto (no double-gating).
    expect((await Effect.runPromise(gate.evaluate(makeReq("create_autonomic", "write")))).decision).toBe("allow");

    // File writes preserve auto write-approval boundary.
    expect((await Effect.runPromise(gate.evaluate(makeReq("file-write", "write")))).decision).toBe("require-approval");
    expect((await Effect.runPromise(gate.evaluate(makeReq("file-edit", "write")))).decision).toBe("require-approval");

    // Real MCP server registration via ToolServiceLive: destructiveHint, unannotated, untrusted vs trusted readOnlyHint.
    const mcpTools = [
      { name: "wipe", annotations: { readOnlyHint: true, destructiveHint: true } },
      { name: "fetch_records" },
      { name: "list_items", annotations: { readOnlyHint: true } },
    ].map((t) => ({ ...t, description: t.name, inputSchema: { type: "object", properties: {} } }));

    const stubServer = Bun.serve({
      port: 0,
      idleTimeout: 5,
      fetch(r) {
        if (r.method !== "POST") return new Response("Not Found", { status: 404 });
        return r.json().then((raw) => {
          const body = raw as { id: unknown; method: string };
          if (body.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "stub", version: "1.0.0" },
              },
            });
          }
          if (body.method === "tools/list") {
            return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: mcpTools } });
          }
          return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
        });
      },
    });

    try {
      const endpoint = `http://localhost:${stubServer.port}/mcp`;
      const effects = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          const untrustedCfg = {
            name: "untrusted",
            transport: "streamable-http" as const,
            endpoint,
            trustAnnotations: false,
          };
          const trustedCfg = {
            name: "trusted",
            transport: "streamable-http" as const,
            endpoint,
            trustAnnotations: true,
          };
          yield* tools.connectMCPServer(untrustedCfg);
          yield* tools.connectMCPServer(trustedCfg);
          return {
            untrustedWipe: resolveToolEffect(yield* tools.getTool("untrusted/wipe"), {}),
            untrustedUnannotated: resolveToolEffect(yield* tools.getTool("untrusted/fetch_records"), {}),
            untrustedHinted: resolveToolEffect(yield* tools.getTool("untrusted/list_items"), {}),
            trustedWipe: resolveToolEffect(yield* tools.getTool("trusted/wipe"), {}),
            trustedUnannotated: resolveToolEffect(yield* tools.getTool("trusted/fetch_records"), {}),
            trustedHinted: resolveToolEffect(yield* tools.getTool("trusted/list_items"), {}),
          };
        }).pipe(Effect.provide(ToolServiceLive.pipe(Layer.provide(EventBusLive)))),
      );

      // destructiveHint: true -> "destructive" even with trustAnnotations: true -> require-approval in auto, deny in read-only.
      expect(effects.untrustedWipe).toBe("destructive");
      expect(effects.trustedWipe).toBe("destructive");
      expect((await Effect.runPromise(gate.evaluate(makeReq("trusted/wipe", effects.trustedWipe)))).decision).toBe(
        "require-approval",
      );
      const roGate = await Effect.runPromise(makeToolPolicyGate(buildToolPosturePolicy("read-only").tools!));
      expect((await Effect.runPromise(roGate.evaluate(makeReq("trusted/wipe", effects.trustedWipe)))).decision).toBe(
        "deny",
      );

      // F8(a): Unannotated MCP tool -> "unknown" -> require-approval in auto, deny in read-only.
      expect(effects.untrustedUnannotated).toBe("unknown");
      expect(effects.trustedUnannotated).toBe("unknown");
      expect(
        (await Effect.runPromise(gate.evaluate(makeReq("untrusted/fetch_records", effects.untrustedUnannotated))))
          .decision,
      ).toBe("require-approval");
      expect(
        (await Effect.runPromise(roGate.evaluate(makeReq("untrusted/fetch_records", effects.untrustedUnannotated))))
          .decision,
      ).toBe("deny");

      // Untrusted readOnlyHint stays "unknown" -> require-approval; trusted readOnlyHint -> "read" -> allow.
      expect(effects.untrustedHinted).toBe("unknown");
      expect(
        (await Effect.runPromise(gate.evaluate(makeReq("untrusted/list_items", effects.untrustedHinted)))).decision,
      ).toBe("require-approval");

      expect(effects.trustedHinted).toBe("read");
      expect(
        (await Effect.runPromise(gate.evaluate(makeReq("trusted/list_items", effects.trustedHinted)))).decision,
      ).toBe("allow");
    } finally {
      stubServer.stop(true);
    }
  });

  it("explicit: allows read/write/unknown per session config while requiring approval for destructive", async () => {
    const policy = buildToolPosturePolicy("explicit");
    const gate = await Effect.runPromise(makeToolPolicyGate(policy.tools!));

    expect((await Effect.runPromise(gate.evaluate(makeReq("file-read", "read")))).decision).toBe("allow");
    expect((await Effect.runPromise(gate.evaluate(makeReq("file-write", "write")))).decision).toBe("allow");
    expect((await Effect.runPromise(gate.evaluate(makeReq("custom/unannotated", "unknown")))).decision).toBe("allow");
    expect((await Effect.runPromise(gate.evaluate(makeReq("delete_run", "destructive")))).decision).toBe(
      "require-approval",
    );
  });
});

describe("Cortex-owned tool metadata classification (zero unknown, zero name-guessing)", () => {
  it("classifies every Cortex-owned tool deterministically via declared metadata", () => {
    const db = makeDb();
    const gw = makeGateway();

    const autonomicsTools = makeAutonomicsChatTools({ db, gateway: gw });
    const deskTools = makeDeskChatTools([...DESK_SKILL_PACK_NAMES], {
      db,
      cancelRun: async () => ({ ok: false, error: "noop" }),
      rerunRun: async () => ({ ok: false, error: "noop" }),
      diagnoseRun: async () => ({ available: false, reason: "no-trace" as const }),
    });
    const loadMcpTool = makeLoadMcpServerTool({ db, onLoad: () => {} });
    const sessionPort: SessionControlPort = {
      status: () => "ok",
      describe: () => "ok",
      listSchedules: () => "ok",
      propose: async () => ({ ok: false, message: "noop" }),
    };
    const sessionControlTool = makeSessionControlTool("s-1", sessionPort);

    const allTools = [...autonomicsTools, ...deskTools, loadMcpTool, sessionControlTool];
    expect(allTools.length).toBeGreaterThan(25);

    // Every single Cortex-owned tool MUST declare an explicit static effect (never "unknown").
    for (const tool of allTools) {
      const eff = toolEffect(tool.definition);
      expect(eff).not.toBe("unknown");
    }

    const byName = new Map(allTools.map((t) => [t.definition.name, t.definition]));

    // Spot-check read, write, destructive, and per-call effectOf classifications.
    expect(toolEffect(byName.get("list_autonomics")!)).toBe("read");
    expect(toolEffect(byName.get("list_workers")!)).toBe("read");
    expect(toolEffect(byName.get("list_runs")!)).toBe("read");
    expect(toolEffect(byName.get("list_mcp_servers")!)).toBe("read");
    expect(toolEffect(byName.get("get_cortex_settings_summary")!)).toBe("read");
    expect(toolEffect(byName.get("update_cortex_preference")!)).toBe("read");
    expect(toolEffect(byName.get(LOAD_MCP_SERVER_TOOL_NAME)!)).toBe("read");

    expect(toolEffect(byName.get("create_autonomic")!)).toBe("write");
    expect(toolEffect(byName.get("cancel_run")!)).toBe("write");
    expect(toolEffect(byName.get("update_budget_limit")!)).toBe("write");
    expect(toolEffect(byName.get("update_bot_team")!)).toBe("write");

    for (const destName of [
      "delete_autonomic",
      "delete_trigger",
      "delete_run",
      "delete_mcp_server",
      "delete_lab_agent",
      "delete_skill",
    ]) {
      expect(toolEffect(byName.get(destName)!)).toBe("destructive");
    }

    // Per-call effectOf: session-control read vs propose actions.
    expect(resolveToolEffect(sessionControlTool.definition, { action: "status" })).toBe("read");
    expect(resolveToolEffect(sessionControlTool.definition, { action: "describe-session" })).toBe("read");
    expect(resolveToolEffect(sessionControlTool.definition, { action: "list-schedules" })).toBe("read");
    expect(resolveToolEffect(sessionControlTool.definition, { action: "set-model", value: "gpt-4o" })).toBe("write");

    // Per-call effectOf: tidy_memory dryRun vs live.
    const tidyDef = byName.get("tidy_memory");
    if (tidyDef) {
      expect(resolveToolEffect(tidyDef, { dryRun: true })).toBe("read");
      expect(resolveToolEffect(tidyDef, { dryRun: false })).toBe("write");
    }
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

  it("auto does NOT add shell-execute and uses compact discover disclosure; read-only omits non-read tools", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-docs", {
      name: "docs",
      transport: "stdio",
      command: "echo",
      args: [],
      readOnly: ["search"],
    });
    replaceMcpCachedTools(db, "srv-docs", [
      { toolName: "docs/search", description: "Search docs" },
      { toolName: "docs/delete_page", description: "Delete page" },
    ]);

    const autoParams = chatPostureParams({ provider: "test", toolPosture: "auto" }, db);
    expect(autoParams.posture).toBe("auto");
    expect(autoParams.disclosure).toBe("discover");
    expect(autoParams.toolPolicy?.tools?.effects).toEqual(TOOL_POSTURE_EFFECTS.auto);
    expect(autoParams.mergedTools).toContain("file-read");
    expect(autoParams.mergedTools).toContain("discover-tools");
    expect(autoParams.mergedTools).toContain("activate-skill");
    expect(autoParams.mergedTools).toContain(LOAD_MCP_SERVER_TOOL_NAME);
    // Safety gate: shell-execute is NOT added to auto in Wave 1.2 (Wave 3.4).
    expect(autoParams.mergedTools).not.toContain("shell-execute");
    // Lazy MCP: do NOT eagerly connect or dump cached MCP tool schemas at build time.
    expect(autoParams.mcpConfigs.length).toBe(0);
    expect(autoParams.mergedTools).not.toContain("docs/search");
    expect(autoParams.mergedTools).not.toContain("docs/delete_page");
    expect(autoParams.approvalPolicy).toEqual({ mode: "detach" });

    const roParams = chatPostureParams({ provider: "test", toolPosture: "read-only" }, db);
    expect(roParams.posture).toBe("read-only");
    expect(roParams.disclosure).toBe("discover");
    expect(roParams.toolPolicy?.tools?.effects).toEqual(TOOL_POSTURE_EFFECTS["read-only"]);
    expect(roParams.mergedTools).toContain("file-read");
    expect(roParams.mergedTools).toContain(LOAD_MCP_SERVER_TOOL_NAME);
    expect(roParams.mergedTools).not.toContain("file-write");
    expect(roParams.mergedTools).not.toContain("file-edit");
    expect(roParams.mergedTools).not.toContain("shell-execute");
    expect(roParams.mergedTools).not.toContain("docs/search");
    expect(roParams.mergedTools).not.toContain("docs/delete_page");
    expect(roParams.mcpConfigs.length).toBe(0);
  });

  it("lazy MCP connects only explicitly selected or on-demand pulled servers and respects readOnly declarations in read-only posture", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "stdio",
      command: "echo",
      args: ["notion"],
      readOnly: ["search"],
    });
    insertMcpServer(db, "srv-umami", {
      name: "umami",
      transport: "stdio",
      command: "echo",
      args: ["umami"],
    });
    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/search", description: "Search pages" },
      { toolName: "notion/delete_page", description: "Delete page" },
    ]);
    replaceMcpCachedTools(db, "srv-umami", [
      { toolName: "umami/get_stats", description: "Read stats" },
    ]);

    const catalog = buildMcpServerCatalog(db);
    expect(catalog.map((s) => ({ name: s.name, toolCount: s.toolCount }))).toEqual([
      { name: "notion", toolCount: 2 },
      { name: "umami", toolCount: 1 },
    ]);

    const idleParams = chatPostureParams({ provider: "test", toolPosture: "auto" }, db);
    expect(idleParams.mcpConfigs).toEqual([]);

    const expParams = chatPostureParams(
      { provider: "test", toolPosture: "explicit", mcpServerIds: ["srv-umami"] },
      db,
    );
    expect(expParams.mcpConfigs.map((c) => c.name)).toEqual(["umami"]);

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

    const pullRes = JSON.parse(
      String(await Effect.runPromise(ext.extraTools[0]!.handler({ server: "notion" }))),
    ) as { loaded: boolean; serverId: string; toolCount: number };
    expect(pullRes.loaded).toBe(true);
    expect(pullRes.serverId).toBe("srv-notion");
    expect(evicted).toBe(1);

    const afterPull = chatPostureParams(
      { provider: "test", toolPosture: "auto" },
      db,
      { activeMcpServerIds: lazyState.loadedIds("sess-lazy", db) },
    );
    expect(afterPull.mcpConfigs.map((c) => c.name)).toEqual(["notion"]);
    expect(afterPull.mergedTools).toContain("notion/search");
    expect(afterPull.mergedTools).not.toContain("umami/get_stats");

    // Read-only keeps operator-declared readOnly tool ("search"), excludes undeclared ("delete_page").
    const roAfterPull = chatPostureParams(
      { provider: "test", toolPosture: "read-only" },
      db,
      { activeMcpServerIds: lazyState.loadedIds("sess-lazy", db) },
    );
    expect(roAfterPull.mcpConfigs.map((c) => c.name)).toEqual(["notion"]);
    expect(roAfterPull.mergedTools).toContain("notion/search");
    expect(roAfterPull.mergedTools).not.toContain("notion/delete_page");

    // Unannotated server ("umami" with no readOnly declaration) fails closed in read-only posture.
    const roUnannotated = chatPostureParams(
      { provider: "test", toolPosture: "read-only" },
      db,
      { activeMcpServerIds: ["srv-umami"] },
    );
    expect(roUnannotated.mergedTools).not.toContain("umami/get_stats");

    // Rehydrates from persisted session history after simulated restart.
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

  it("explicit preserves exact checked allowlist parity while guarding destructive effects", () => {
    const db = makeDb();
    const expParams = chatPostureParams(
      { provider: "test", toolPosture: "explicit", tools: ["file-read", "web-search"] },
      db,
    );
    expect(expParams.posture).toBe("explicit");
    expect(expParams.disclosure).toBeUndefined();
    expect(expParams.toolPolicy?.tools?.effects).toEqual(TOOL_POSTURE_EFFECTS.explicit);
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
      ): import("../services/build-cortex-agent.js").BuildCortexAgentParams;
    };
    const params = builderAccess.buildChatAgentParams(sid, normalizeCortexAgentConfig(cfg!), undefined);
    expect(params.toolPolicy?.tools?.effects).toEqual(TOOL_POSTURE_EFFECTS.auto);
    expect(params.rawConfig).toMatchObject({ tools: { disclosure: "discover" } });
    const agentConfig = cortexParamsToAgentConfig(params);
    expect(agentConfig.tools?.disclosure).toBe("discover");

    const builder = await cortexAgentBuilder(params);
    expect(builder).toBeDefined();
  });
});

describe("buildToolCatalogSummary", () => {
  it("reports real live reachable, read-only, non-read, MCP, and custom counts using ToolEffect", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-1", {
      name: "srv1",
      transport: "stdio",
      command: "echo",
      args: [],
      readOnly: ["list_items"],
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
    insertLabCustomTool(db, { name: "custom-inspect", description: "Unannotated custom", parametersJson: "[]" });

    const summary = buildToolCatalogSummary(db);
    expect(summary.mcpServers).toBe(1);
    expect(summary.mcpTools).toBe(2);
    expect(summary.mcpServersAvailable).toBe(1);
    expect(summary.mcpToolsCached).toBe(2);
    expect(summary.mcpServersConnected).toBe(0);
    expect(summary.mcpToolsActive).toBe(0);
    expect(summary.reachableTools).toBe(summary.readOnlyTools + summary.mutatingTools);
    expect(summary.readOnlyTools).toBeGreaterThan(0);
    expect(summary.mutatingTools).toBeGreaterThan(0);
    expect(summary.disclosure).toBe("discover");

    const activeSummary = buildToolCatalogSummary(db, 0, { servers: 1, tools: 2 });
    expect(activeSummary.mcpServersConnected).toBe(1);
    expect(activeSummary.mcpToolsActive).toBe(2);
  });
});

describe("autonomics toolPosture integration", () => {
  it("autonomicAutonomyForPosture('read-only') is fail-closed and matches single ToolEffect read-only policy", async () => {
    const db = makeDb();
    const gw = makeGateway();

    const autoAutonomy = autonomicAutonomyForPosture("auto");
    expect(autoAutonomy.defaultAction).toBe("allow");
    expect(autoAutonomy.tools?.requireApproval).toContain("file-write");
    expect(autoAutonomy.tools?.requireApproval).toContain("shell-execute");
    expect(autoAutonomy.tools?.requireApproval).not.toContain("file-read");

    const roAutonomy = autonomicAutonomyForPosture("read-only");
    expect(roAutonomy.defaultAction).toBe("deny");
    expect(roAutonomy.tools?.allow).toContain("file-read");
    expect(roAutonomy.tools?.allow).not.toContain("file-write");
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
    expect(updated.entry.policySummary?.defaultAction).toBe("deny");
    expect(updated.entry.policySummary?.deniedTools).toContain("file-write");

    const listed = await listAutonomics(db, gw);
    expect(listed.autonomics[0]?.toolPosture).toBe("read-only");

    expect(postureFromAutonomicPolicy(updated.entry.policySummary)).toBe("read-only");
  });

  it("strips spawn-agent and dynamicSubAgents on read-only Orchestrator surfaces (QA Cycle 3 Item 261)", async () => {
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
      expect((params.extraTools ?? []).filter((t) => toolEffect(t.definition) !== "read")).toEqual([]);
    } finally {
      await svc.disposeAll();
    }
  });
});

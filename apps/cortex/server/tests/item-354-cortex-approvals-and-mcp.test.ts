// Run: bun run repo test apps/cortex/server/tests/item-354-cortex-approvals-and-mcp.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, Layer, Option } from "effect";
import { applySchema } from "../db/schema.js";
import { upsertMcpServer } from "../db/mcp-queries.js";
import { createChatSession } from "../db/chat-queries.js";
import { makeCortexChatTool } from "../ops/cortex-chat-tool.js";
import { getCortexOp, projectOpToJsonSchema, type CortexOpDeps } from "../ops/registry.js";
import type { AutonomicsGateway } from "../services/autonomics.js";
import type { OllamaEndpointStore } from "../services/ollama-cloud.js";
import { ProviderKeyStore } from "../services/provider-key-store.js";
import { CortexRunnerService } from "../services/runner-service.js";
import { CortexStoreService } from "../services/store-service.js";
import { parseConfigBody } from "../services/mcp-config-import.js";
import { resolveToolPostureBundle } from "../services/tool-posture.js";
import { ChatApprovals, type ApprovableAgent, type ChatApprovalHost } from "../services/chat-approvals.js";
import { durableApprovals } from "../services/durable-approvals.js";
import { TurnTraceRecorder } from "../services/chat-turn-trace.js";
import { makeSqliteTrustGrantStore } from "../services/sqlite-trust-grant-store.js";
import { persistSessionPlan, seedTodoOf } from "../services/chat-session-plan.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

const dbs: Database[] = [];
const registeredRunIds: string[] = [];
afterEach(async () => {
  while (registeredRunIds.length > 0) {
    const runId = registeredRunIds.pop();
    if (runId) await durableApprovals.finalize(runId);
  }
  while (dbs.length > 0) dbs.pop()?.close();
  rmTmpDirs();
});

function openDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  dbs.push(db);
  return db;
}

describe("Item 354 — Cortex MCP trustMode, approvals sessionId/global workspaceRoot, and paused context", () => {
  it("parseConfigBody round-trips valid trustMode values and ignores invalid ones", () => {
    for (const mode of ["ask", "trust-hints", "read-only-server", "trust-all"] as const) {
      const cfg = parseConfigBody({
        name: "docs",
        endpoint: "https://docs.example.test/mcp",
        trustMode: mode,
      });
      expect(cfg).not.toBeNull();
      expect(cfg!.trustMode).toBe(mode);
    }
    const invalid = parseConfigBody({
      name: "docs",
      endpoint: "https://docs.example.test/mcp",
      trustMode: "bogus-mode",
    });
    expect(invalid).not.toBeNull();
    expect(invalid!.trustMode).toBeUndefined();
  }, 15000);

  it("resolveToolPostureBundle defaults unset user-installed MCP servers to trust-hints in auto/answer-for-me while honoring explicit ask and strict postures", () => {
    const db = openDb();
    upsertMcpServer(db, "srv-unset", {
      name: "docs",
      transport: "streamable-http",
      endpoint: "https://docs.example.test/mcp",
    });
    upsertMcpServer(db, "srv-ask", {
      name: "strict-srv",
      transport: "streamable-http",
      endpoint: "https://strict.example.test/mcp",
      trustMode: "ask",
    });

    const autoBundle = resolveToolPostureBundle(
      { toolPosture: "auto", mcpServerIds: ["srv-unset", "srv-ask"] },
      db,
    );
    expect(autoBundle.mcpConfigs.find((c) => c.name === "docs")?.trustMode).toBe("trust-hints");
    expect(autoBundle.mcpConfigs.find((c) => c.name === "strict-srv")?.trustMode).toBe("ask");

    const afmBundle = resolveToolPostureBundle(
      { toolPosture: "answer-for-me", mcpServerIds: ["srv-unset", "srv-ask"] },
      db,
    );
    expect(afmBundle.mcpConfigs.find((c) => c.name === "docs")?.trustMode).toBe("trust-hints");
    expect(afmBundle.mcpConfigs.find((c) => c.name === "strict-srv")?.trustMode).toBe("ask");

    const askBundle = resolveToolPostureBundle(
      { toolPosture: "require-approval", mcpServerIds: ["srv-unset"] },
      db,
    );
    expect(askBundle.mcpConfigs.find((c) => c.name === "docs")?.trustMode).toBeUndefined();
  }, 15000);

  it("ChatApprovals forwards sessionId in approveRun opts and keeps scope: global grants free of scratch workspaceRoot", async () => {
    const db = openDb();
    const sessionId = createChatSession(db, { name: "Item 354", agentConfig: {} });

    const seenApproveOpts: unknown[] = [];
    const fakeAgent: ApprovableAgent = {
      approveRun: async (_runId, opts) => {
        seenApproveOpts.push(opts);
        return {
          output: "Done",
          success: true,
          taskId: "t1",
          agentId: "a1",
          metadata: { duration: 10, cost: 0, tokensUsed: 10, stepsCount: 1 },
        };
      },
      denyRun: async () => ({
        output: "Denied",
        success: false,
        taskId: "t1",
        agentId: "a1",
        metadata: { duration: 10, cost: 0, tokensUsed: 10, stepsCount: 1 },
      }),
      respondToInteraction: async () => ({
        output: "OK",
        success: true,
        taskId: "t1",
        agentId: "a1",
        metadata: { duration: 10, cost: 0, tokensUsed: 10, stepsCount: 1 },
      }),
      resumeRun: async () => ({
        output: "OK",
        success: true,
        taskId: "t1",
        agentId: "a1",
        metadata: { duration: 10, cost: 0, tokensUsed: 10, stepsCount: 1 },
      }),
    };

    const host: ChatApprovalHost = {
      acquireTurn: () => () => undefined,
      agentFor: async () => fakeAgent,
      agentIdFor: () => "agent-354",
      persistExchange: () => undefined,
      evict: async () => undefined,
    };

    const approvals = new ChatApprovals(db, host);
    registeredRunIds.push("run-1");
    approvals.onPaused(sessionId, "Check docs", {
      runId: "run-1",
      gateId: "gate-1",
      toolName: "docs/list_docs",
      args: {},
    });

    const outcome = await approvals.resolve(sessionId, "run-1", "approved", undefined, {
      grant: {
        scope: "global",
        target: "mcp:docs:list_docs",
        effectCeiling: "read",
        workspaceRoot: "/tmp/.cortex/scratch/chat-sess-354",
      },
    });
    expect(outcome.ok).toBe(true);
    expect(seenApproveOpts.length).toBe(1);
    const opts = seenApproveOpts[0] as {
      sessionId?: string;
      grant?: { scope?: string; workspaceRoot?: string; scopeOwnerId?: string };
    };
    expect(opts.sessionId).toBe(sessionId);
    expect(opts.grant?.scope).toBe("global");
    expect(opts.grant?.scopeOwnerId).toBe("global");
    expect(opts.grant?.workspaceRoot).toBeUndefined();

    // Persisted SQLite row has empty workspace_root so it matches across all sessions
    const store = makeSqliteTrustGrantStore(db);
    const grants = await Effect.runPromise(store.list({ scope: "global" }));
    expect(grants.length).toBe(1);
    expect(grants[0]!.workspaceRoot).toBeUndefined();
    const rawRow = db
      .prepare("SELECT workspace_root FROM cortex_trust_grants WHERE id = ?")
      .get(grants[0]!.id) as { workspace_root: string };
    expect(rawRow.workspace_root).toBe("");
  }, 15000);

  it("rowToPending projects leg_events_json into pausedTurnTrace + pausedNarration, and persistSessionPlan preserves pre-pause todo items", () => {
    const db = openDb();
    const sessionId = createChatSession(db, { name: "Pause Context", agentConfig: {} });

    const host: ChatApprovalHost = {
      acquireTurn: () => () => undefined,
      agentFor: async () => {
        throw new Error("unused");
      },
      agentIdFor: () => "agent-ctx",
      persistExchange: () => undefined,
      evict: async () => undefined,
    };
    const approvals = new ChatApprovals(db, host);
    const recorder = new TurnTraceRecorder();
    recorder.record({
      _tag: "ThoughtEmitted",
      content: "I should load the docs MCP server and track steps first.",
      iteration: 1,
    });
    recorder.record({
      _tag: "ToolCallStarted",
      toolName: "load_mcp_server",
      callId: "tc-1",
      args: { server: "reactive-agents-docs" },
    });
    recorder.record({
      _tag: "ToolCallCompleted",
      toolName: "load_mcp_server",
      callId: "tc-1",
      durationMs: 42,
      success: true,
      result: "Connected reactive-agents-docs (8 tools)",
    });
    recorder.record({
      _tag: "TextDelta",
      text: "Loaded the docs server, now querying documentation...",
    });

    registeredRunIds.push("run-pause-1");
    const held = approvals.holdIfPaused(
      sessionId,
      "Inspect reactive-agents docs",
      {
        pendingApproval: {
          runId: "run-pause-1",
          gateId: "gate-pause-1",
          toolName: "reactive-agents-docs/list_docs",
          args: { limit: 10 },
          pauseReasonKind: "mcp-unannotated",
        },
      },
      recorder,
    );
    expect(held).toBe(true);

    // Simulate chat-turn-executor calling persistSessionPlan inside holdIfPaused
    persistSessionPlan(db, sessionId, {
      plan: undefined,
      todo: () => [
        { id: "t1", title: "Load reactive-agents-docs server", status: "completed" },
        { id: "t2", title: "List docs pages", status: "in_progress" },
      ],
    });

    const pending = approvals.list(sessionId).find((p) => p.runId === "run-pause-1");
    expect(pending).toBeDefined();
    expect(pending!.pausedTurnTrace?.toolCalls?.length).toBe(1);
    expect(pending!.pausedTurnTrace?.toolCalls?.[0]?.name).toBe("load_mcp_server");
    expect(pending!.pausedTurnTrace?.reasoningSteps?.length).toBe(1);
    expect(pending!.pausedNarration).toContain("Loaded the docs server");

    const reloadedTodo = seedTodoOf(db, sessionId);
    expect(reloadedTodo.length).toBe(2);
    expect(reloadedTodo[0]?.title).toBe("Load reactive-agents-docs server");
  }, 15000);
});

function makeMcpOpDeps(db: Database, testMcpServer: NonNullable<CortexOpDeps["testMcpServer"]>): CortexOpDeps {
  const keysDir = tmpDir("mcp-test-op-keys");
  const providerKeys = new ProviderKeyStore({ dir: keysDir });
  const ollamaEndpoint: OllamaEndpointStore = {
    get: () => undefined,
    set: () => true,
  } as unknown as OllamaEndpointStore;
  const gateway: AutonomicsGateway = {
    listProcesses: () => [],
    startProcess: () => undefined,
    stopProcess: () => undefined,
    agentRemoved: () => undefined,
    triggerNow: async () => ({ error: "disabled-in-test" }),
  };
  const storeLayer = Layer.succeed(CortexStoreService, {
    getRecentRuns: () => Effect.succeed([]),
    getRunDetail: () => Effect.succeed(Option.none()),
    getRunEvents: () => Effect.succeed([]),
  } as unknown as CortexStoreService["Type"]);
  const runnerLayer = Layer.succeed(CortexRunnerService, {
    getActive: () => Effect.succeed(new Map()),
    stop: () => Effect.succeed({ ok: true, stopped: false }),
    start: () => Effect.succeed({ runId: "test-run", agentId: "test-agent" }),
  } as unknown as CortexRunnerService["Type"]);

  return {
    db,
    gateway,
    storeLayer,
    runnerLayer,
    runCauseReader: {
      causeOf: () => Effect.succeed({ available: false as const, reason: "no-trace" as const }),
      traceFileOf: () => Effect.succeed(null),
      causeOfTrace: () => Effect.succeed({ available: false as const, reason: "no-trace" as const }),
      analyzeTrace: () => Effect.succeed({ available: false as const, reason: "no-trace" as const }),
    } as unknown as CortexOpDeps["runCauseReader"],
    inboxOpts: {},
    providerKeys,
    ollamaEndpoint,
    testMcpServer,
  };
}

describe("cortex(op='mcp.test') serverId and backward-compatible name lookup", () => {
  it("exposes both serverId and name in mcp.test JSON Schema projection", () => {
    const op = getCortexOp("mcp.test")!;
    const schema = projectOpToJsonSchema(op);
    const props = (schema.properties ?? {}) as Record<string, unknown>;
    expect(props.serverId).toBeDefined();
    expect(props.name).toBeDefined();
  }, 15000);

  it("tests an MCP server by valid serverId (flat and nested input) and by backward-compatible name", async () => {
    const db = openDb();
    upsertMcpServer(db, "srv-docs-123", {
      name: "docs",
      transport: "streamable-http",
      endpoint: "https://docs.example.test/mcp",
    });

    const probedIds: string[] = [];
    const deps = makeMcpOpDeps(db, async (serverId) => {
      probedIds.push(serverId);
      return {
        ok: true,
        checkedAt: 1700000000000,
        tools: [{ toolName: "list_docs", description: "List docs" }],
      };
    });
    const cortexTool = makeCortexChatTool(deps);

    // 1. Flat top-level serverId via cortex(op='mcp.test', serverId=...)
    const byFlatId = (await Effect.runPromise(
      cortexTool.handler({ op: "mcp.test", serverId: "srv-docs-123" }),
    )) as Record<string, unknown>;
    expect(byFlatId.ok).toBe(true);
    expect(byFlatId.serverId).toBe("srv-docs-123");
    expect(byFlatId.name).toBe("docs");

    // 2. Nested input.serverId via cortex(op='mcp.test', input={ serverId: ... })
    const byNestedId = (await Effect.runPromise(
      cortexTool.handler({ op: "mcp.test", input: { serverId: "srv-docs-123" } }),
    )) as Record<string, unknown>;
    expect(byNestedId.ok).toBe(true);
    expect(byNestedId.serverId).toBe("srv-docs-123");
    expect(byNestedId.name).toBe("docs");

    // 3. Backward-compatible name lookup
    const byName = (await Effect.runPromise(
      cortexTool.handler({ op: "mcp.test", name: "docs" }),
    )) as Record<string, unknown>;
    expect(byName.ok).toBe(true);
    expect(byName.serverId).toBe("srv-docs-123");
    expect(byName.name).toBe("docs");

    expect(probedIds).toEqual(["srv-docs-123", "srv-docs-123", "srv-docs-123"]);
  }, 15000);

  it("fails with not-found for an unknown serverId and invalid-params when neither serverId nor name is provided", async () => {
    const db = openDb();
    const deps = makeMcpOpDeps(db, async () => ({
      ok: true,
      checkedAt: 1700000000000,
      tools: [],
    }));
    const cortexTool = makeCortexChatTool(deps);

    const unknownErr = await Effect.runPromise(
      Effect.flip(cortexTool.handler({ op: "mcp.test", serverId: "srv-does-not-exist" })),
    );
    expect(unknownErr.message).toContain("srv-does-not-exist");
    expect(unknownErr.message.toLowerCase()).toContain("not found");

    const missingErr = await Effect.runPromise(
      Effect.flip(cortexTool.handler({ op: "mcp.test" })),
    );
    expect(missingErr.message).toContain("serverId");
    expect(missingErr.message).toContain("name");

    // Direct op.run also returns CortexOpError with code not-found / invalid-params
    const op = getCortexOp("mcp.test")!;
    const directNotFound = await Effect.runPromise(
      Effect.flip(op.run(deps, { serverId: "srv-does-not-exist" })),
    );
    expect(directNotFound._tag).toBe("CortexOpError");
    expect(directNotFound.code).toBe("not-found");

    const directInvalid = await Effect.runPromise(
      Effect.flip(op.run(deps, {})),
    );
    expect(directInvalid._tag).toBe("CortexOpError");
    expect(directInvalid.code).toBe("invalid-params");
  }, 15000);
});

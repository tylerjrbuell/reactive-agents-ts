// Run: bun run repo test apps/cortex/server/tests/item-354-cortex-approvals-and-mcp.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { upsertMcpServer } from "../db/mcp-queries.js";
import { createChatSession } from "../db/chat-queries.js";
import { parseConfigBody } from "../services/mcp-config-import.js";
import { resolveToolPostureBundle } from "../services/tool-posture.js";
import { ChatApprovals, type ApprovableAgent, type ChatApprovalHost } from "../services/chat-approvals.js";
import { durableApprovals } from "../services/durable-approvals.js";
import { TurnTraceRecorder } from "../services/chat-turn-trace.js";
import { makeSqliteTrustGrantStore } from "../services/sqlite-trust-grant-store.js";
import { persistSessionPlan, seedTodoOf } from "../services/chat-session-plan.js";

const dbs: Database[] = [];
const registeredRunIds: string[] = [];
afterEach(async () => {
  while (registeredRunIds.length > 0) {
    const runId = registeredRunIds.pop();
    if (runId) await durableApprovals.finalize(runId);
  }
  while (dbs.length > 0) dbs.pop()?.close();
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

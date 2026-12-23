import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { appendChatTurn, createChatSession } from "../db/chat-queries.js";
import { upsertRun } from "../db/queries.js";
import { insertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import {
  DeskTurnState,
  composeDeskChatExtensions,
  hasPersistedDeskActivations,
  makeDeskChatTools,
  type DeskChatToolsDeps,
} from "../services/cortex-desk-chat-tools.js";
import { buildToolPosturePolicy } from "../services/tool-posture.js";
import { makeToolPolicyGate, toolEffect, type DefinedTool } from "@reactive-agents/tools";
import type { ProviderKeyStatus, ProviderKeyStore } from "../services/provider-key-store.js";
import type { ModelCalibrationReader } from "../services/model-calibration.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

function findTool(tools: readonly DefinedTool[], name: string): DefinedTool {
  const found = tools.find((t) => t.definition.name === name);
  if (!found) throw new Error(`tool not found: ${name}`);
  return found;
}

async function callTool(tools: readonly DefinedTool[], name: string, args: Record<string, unknown>): Promise<string> {
  const out = await Effect.runPromise(findTool(tools, name).handler(args));
  return String(out);
}

function assertFlatSchema(tools: readonly DefinedTool[]): void {
  for (const tool of tools) {
    for (const p of tool.definition.parameters) {
      expect(["string", "number", "boolean", "array"]).toContain(p.type);
    }
  }
}

const CANARY_KEY = "sk-SECRET-CANARY-123";
const CANARY_HEADER = "Bearer SECRET-HEADER-CANARY-456";
const CANARY_ENV = "ghp_SECRET_ENV_CANARY_789";

function makeMockKeyStore(): ProviderKeyStore {
  const statuses: readonly ProviderKeyStatus[] = [
    {
      provider: "openai",
      env: ["OPENAI_API_KEY"],
      envSet: true,
      stored: { masked: CANARY_KEY, updatedAt: 1000, preferStored: true },
      unreadable: false,
      source: "stored",
      appliesToAgents: true,
    },
    {
      provider: "anthropic",
      env: ["ANTHROPIC_API_KEY"],
      envSet: false,
      stored: null,
      unreadable: false,
      source: "none",
      appliesToAgents: true,
    },
  ];
  return {
    list: () => ({ ok: true, value: statuses }),
  } as ProviderKeyStore;
}

describe("cortex desk chat tools (4 progressive-disclosure packs)", () => {
  it("attaches ZERO tools and ZERO system lines on unrelated turns", () => {
    const db = makeDb();
    const ext = composeDeskChatExtensions({
      activePacks: [],
      deps: { db },
    });
    expect(ext.extraTools).toHaveLength(0);
    expect(ext.systemLines).toHaveLength(0);
  });

  it("enforces flat schemas and approval-gate flags on all mutating/destructive tools", async () => {
    const db = makeDb();
    const allTools = makeDeskChatTools(
      ["cortex-runs", "cortex-inbox", "cortex-mcp", "cortex-settings"],
      { db },
    );
    assertFlatSchema(allTools);

    for (const name of [
      "cancel_run",
      "rerun_run",
      "delete_run",
      "resolve_decision_gate",
      "set_mcp_server_enabled",
      "test_mcp_server",
      "delete_mcp_server",
      "update_budget_limit",
    ]) {
      const tool = findTool(allTools, name);
      expect(tool.definition.requiresApproval).toBe(true);
      expect(tool.definition.mutatesExternalState).toBe(true);
    }

    for (const name of [
      "list_runs",
      "get_run_summary",
      "list_inbox_items",
      "list_mcp_servers",
      "get_cortex_settings_summary",
      "get_model_calibration",
      "update_cortex_preference",
    ]) {
      const tool = findTool(allTools, name);
      expect(tool.definition.requiresApproval ?? false).toBe(false);
      expect(tool.definition.mutatesExternalState).toBe(false);
    }

    const autoPolicy = buildToolPosturePolicy("auto");
    const roPolicy = buildToolPosturePolicy("read-only");
    const autoGate = await Effect.runPromise(makeToolPolicyGate(autoPolicy.tools!));
    const roGate = await Effect.runPromise(makeToolPolicyGate(roPolicy.tools!));
    for (const name of [
      "list_runs",
      "get_run_summary",
      "list_inbox_items",
      "list_mcp_servers",
      "get_cortex_settings_summary",
      "get_model_calibration",
      "update_cortex_preference",
    ]) {
      const def = findTool(allTools, name).definition;
      const eff = toolEffect(def);
      expect(eff).toBe("read");
      const d = await Effect.runPromise(
        autoGate.evaluate({
          toolName: name,
          riskLevel: def.riskLevel,
          requiresApproval: def.requiresApproval,
          arguments: {},
          agentId: "a",
          sessionId: "s",
          effect: eff,
        }),
      );
      expect(d.decision).toBe("allow");
    }
    for (const name of [
      "cancel_run",
      "rerun_run",
      "delete_run",
      "resolve_decision_gate",
      "set_mcp_server_enabled",
      "test_mcp_server",
      "delete_mcp_server",
      "update_budget_limit",
    ]) {
      const def = findTool(allTools, name).definition;
      const eff = toolEffect(def);
      expect(def.requiresApproval).toBe(true);
      const roDecision = await Effect.runPromise(
        roGate.evaluate({
          toolName: name,
          riskLevel: def.riskLevel,
          requiresApproval: def.requiresApproval,
          arguments: {},
          agentId: "a",
          sessionId: "s",
          effect: eff,
        }),
      );
      expect(roDecision.decision).toBe("deny");
      if (eff === "destructive") {
        const autoDecision = await Effect.runPromise(
          autoGate.evaluate({
            toolName: name,
            riskLevel: def.riskLevel,
            requiresApproval: def.requiresApproval,
            arguments: {},
            agentId: "a",
            sessionId: "s",
            effect: eff,
          }),
        );
        expect(autoDecision.decision).toBe("require-approval");
      }
    }
  });

  it("cortex-runs: list, bounded summary, cancel, rerun, delete happy & error paths", async () => {
    const db = makeDb();
    upsertRun(db, "agent-a", "run-1", "Alpha run");
    db.prepare(`UPDATE cortex_runs SET status = 'failed', provider = 'ollama', model = 'qwen3:4b', cost_usd = 0.012, tokens_used = 420 WHERE run_id = ?`).run("run-1");

    const calls: string[] = [];
    const deps: DeskChatToolsDeps = {
      db,
      cancelRun: async (id) => {
        calls.push(`cancel:${id}`);
        return id === "run-1" ? { ok: true, outcome: "pending" } : { ok: false, error: "not live" };
      },
      rerunRun: async (id) => {
        calls.push(`rerun:${id}`);
        return id === "run-1" ? { ok: true, runId: "run-2", agentId: "agent-a" } : { ok: false, error: "not found" };
      },
      diagnoseRun: async (id) =>
        id === "run-1"
          ? {
              available: true,
              runId: "run-1",
              cause: "strategy-error",
              headline: "Hit iteration limit",
              nextActions: ["Raise maxIterations"],
              confidence: "decisive",
              outcomeStatus: "failed",
              evidence: [],
              missing: [],
              attribution: {
                verdict: "harness",
                reason: "Loop cap reached",
                confidence: "decisive",
                evidence: [],
                missing: [],
                alsoMatched: [],
              },
            }
          : { available: false, reason: "no-trace" },
    };

    const tools = makeDeskChatTools(["cortex-runs"], deps);
    const listed = JSON.parse(await callTool(tools, "list_runs", { status: "failed", query: "alpha", limit: 5 }));
    expect(listed.runs).toHaveLength(1);
    expect(listed.runs[0].runId).toBe("run-1");

    const summary = JSON.parse(await callTool(tools, "get_run_summary", { runId: "run-1" }));
    expect(summary.runId).toBe("run-1");
    expect(summary.cost.usd).toBe(0.012);
    expect(summary.cause.headline).toBe("Hit iteration limit");
    expect(summary.events).toBeUndefined();

    const missing = await callTool(tools, "get_run_summary", { runId: "nope" });
    expect(missing).toContain("error:");

    const cancelled = JSON.parse(await callTool(tools, "cancel_run", { runId: "run-1" }));
    expect(cancelled.ok).toBe(true);
    expect(await callTool(tools, "cancel_run", { runId: "nope" })).toContain("error:");

    const rerun = JSON.parse(await callTool(tools, "rerun_run", { runId: "run-1", model: "qwen3:8b" }));
    expect(rerun.runId).toBe("run-2");

    const deleted = JSON.parse(await callTool(tools, "delete_run", { runId: "run-1" }));
    expect(deleted.deleted).toBe(true);
    expect(await callTool(tools, "delete_run", { runId: "run-1" })).toContain("error:");
    expect(calls).toEqual(["cancel:run-1", "cancel:nope", "rerun:run-1"]);
  });

  it("cortex-inbox: lists empty/bounded items and returns structured error when gate is missing", async () => {
    const db = makeDb();
    const tools = makeDeskChatTools(["cortex-inbox"], {
      db,
      inboxOpts: { db, dbPaths: [] },
    });

    const listed = JSON.parse(await callTool(tools, "list_inbox_items", { limit: 10 }));
    expect(Array.isArray(listed.decisionGates)).toBe(true);
    expect(Array.isArray(listed.workItems)).toBe(true);
    expect(Array.isArray(listed.waits)).toBe(true);

    const missingGate = await callTool(tools, "resolve_decision_gate", {
      gateId: "missing-gate",
      action: "approve",
      note: "looks good",
    });
    expect(missingGate).toContain("error:");

    const missingAnswer = await callTool(tools, "resolve_decision_gate", {
      gateId: "g-1",
      action: "answer",
    });
    expect(missingAnswer).toContain("error:");
  });

  it("cortex-mcp: lists servers WITHOUT leaking env/header secrets, toggles, tests, deletes", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-1", {
      name: "secret-mcp",
      transport: "streamable-http",
      endpoint: "https://example.com/mcp?token=" + CANARY_KEY,
      headers: { Authorization: CANARY_HEADER },
      env: { GITHUB_TOKEN: CANARY_ENV },
    });
    replaceMcpCachedTools(db, "srv-1", [{ toolName: "ping", description: "Ping" }]);

    const tools = makeDeskChatTools(["cortex-mcp"], {
      db,
      connectedMcpServerNames: new Set(["secret-mcp"]),
      testMcpServer: async (serverId) =>
        serverId === "srv-1"
          ? { ok: true, checkedAt: 1234, tools: [{ toolName: "ping", description: "Ping" }] }
          : null,
    });

    const rawList = await callTool(tools, "list_mcp_servers", {});
    expect(rawList).not.toContain(CANARY_KEY);
    expect(rawList).not.toContain(CANARY_HEADER);
    expect(rawList).not.toContain(CANARY_ENV);
    expect(rawList).not.toContain("Authorization");
    expect(rawList).not.toContain("GITHUB_TOKEN");

    const parsed = JSON.parse(rawList);
    expect(parsed.servers).toEqual([
      {
        name: "secret-mcp",
        enabled: true,
        connected: true,
        cachedToolCount: 1,
        transport: "streamable-http",
        lastStatus: null,
        lastCheckedAt: null,
      },
    ]);

    const toggled = JSON.parse(await callTool(tools, "set_mcp_server_enabled", { name: "secret-mcp", enabled: false }));
    expect(toggled.enabled).toBe(false);

    const tested = JSON.parse(await callTool(tools, "test_mcp_server", { name: "secret-mcp" }));
    expect(tested.ok).toBe(true);
    expect(tested.toolCount).toBe(1);

    const deleted = JSON.parse(await callTool(tools, "delete_mcp_server", { name: "secret-mcp" }));
    expect(deleted.deleted).toBe(true);
    expect(await callTool(tools, "delete_mcp_server", { name: "secret-mcp" })).toContain("error:");
  });

  it("cortex-settings: NEVER leaks canary secrets, updates non-secret prefs, gates budget limits, and returns calibration", async () => {
    const db = makeDb();
    const calibrationReader: ModelCalibrationReader = {
      read: (model) => ({
        model,
        status: "none",
        settings: [],
        observations: {
          sampleCount: 3,
          runs: 3,
          window: 20,
          threshold: 5,
          parallelRuns: 1,
          classifierMissRuns: 0,
          actOrAnswerRuns: 0,
          forcedCalls: 0,
          forcedCallsSucceeded: 0,
          noCallStallTurns: 0,
          unforcedToolWorkTurns: 0,
        },
        entropy: null,
        bandit: null,
      }),
    };
    const tools = makeDeskChatTools(["cortex-settings"], {
      db,
      keyStore: makeMockKeyStore(),
      defaultProvider: "ollama",
      defaultModel: "qwen3:4b",
      ollamaEndpoint: () => "http://127.0.0.1:11434",
      listOllamaModels: async () => ["qwen3:4b", "llama3.2:3b"],
      voiceEnabled: () => ({ stt: true, tts: false }),
      webSearchEnabled: () => true,
      env: { OPENAI_API_KEY: CANARY_KEY, BRAVE_API_KEY: CANARY_ENV },
      calibrationReader,
    });

    const rawSummary = await callTool(tools, "get_cortex_settings_summary", {});
    expect(rawSummary).not.toContain(CANARY_KEY);
    expect(rawSummary).not.toContain(CANARY_HEADER);
    expect(rawSummary).not.toContain(CANARY_ENV);

    const parsed = JSON.parse(rawSummary);
    expect(parsed.preferences.theme).toBe("dark");
    expect(parsed.defaultProvider).toBe("ollama");
    expect(parsed.defaultModel).toBe("qwen3:4b");
    expect(parsed.ollamaModels).toEqual(["qwen3:4b", "llama3.2:3b"]);
    expect(parsed.voice).toEqual({ stt: true, tts: false });
    expect(parsed.webSearchEnabled).toBe(true);
    const openaiKey = parsed.keyPresence.find((k: { provider: string }) => k.provider === "openai");
    expect(openaiKey).toEqual({ provider: "openai", configured: true, envSet: true, stored: true, source: "stored" });
    expect(openaiKey.masked).toBeUndefined();

    // Update valid non-secret preferences
    const themeRes = JSON.parse(await callTool(tools, "update_cortex_preference", { key: "theme", value: "light" }));
    expect(themeRes.ok).toBe(true);
    expect(themeRes.value).toBe("light");
    expect(themeRes.preferences.theme).toBe("light");

    const modelRes = JSON.parse(await callTool(tools, "update_cortex_preference", { key: "defaultModel", value: "qwen3:8b" }));
    expect(modelRes.ok).toBe(true);
    expect(modelRes.value).toBe("qwen3:8b");

    // Reject secret keys and invalid values
    const secretErr = await callTool(tools, "update_cortex_preference", { key: "openaiApiKey", value: CANARY_KEY });
    expect(secretErr).toContain("error:");
    expect(secretErr).not.toContain(CANARY_KEY);
    expect(await callTool(tools, "update_cortex_preference", { key: "theme", value: "neon" })).toContain("error:");
    expect(await callTool(tools, "update_cortex_preference", { key: "runRetentionDays", value: "999" })).toContain("error:");

    // Create and update budget limit (approval-gated tool)
    const createdBudget = JSON.parse(
      await callTool(tools, "update_budget_limit", { scope: "global", period: "day", limitUsd: 5, warnPct: 75 }),
    );
    expect(createdBudget.ok).toBe(true);
    expect(createdBudget.action).toBe("created");
    expect(createdBudget.budget.limitUsd).toBe(5);
    expect(createdBudget.budget.warnPct).toBe(75);

    const updatedBudget = JSON.parse(
      await callTool(tools, "update_budget_limit", { scope: "global", period: "day", limitUsd: 12.5 }),
    );
    expect(updatedBudget.ok).toBe(true);
    expect(updatedBudget.action).toBe("updated");
    expect(updatedBudget.budget.id).toBe(createdBudget.budget.id);
    expect(updatedBudget.budget.limitUsd).toBe(12.5);

    const cal = JSON.parse(await callTool(tools, "get_model_calibration", { model: "qwen3:4b" }));
    expect(cal.model).toBe("qwen3:4b");
    expect(cal.observations.sampleCount).toBe(3);
  });

  it("rehydrates sticky desk pack state after cold restart from cortex_chat_turns", async () => {
    const db = makeDb();
    const sessionId = createChatSession(db, { name: "Runs check", agentConfig: {} });
    appendChatTurn(db, { sessionId, role: "user", content: "list my recent runs", tokensUsed: 0 });
    appendChatTurn(db, {
      sessionId,
      role: "assistant",
      content: "Here are your runs.",
      tokensUsed: 10,
      toolsUsed: ["list_runs"],
      trace: {
        reasoningSteps: [],
        toolCalls: [],
        skills: {
          available: 0,
          roots: [],
          pinned: ["cortex-mcp"],
          activations: [{ name: "cortex-runs", via: "agent" }],
        },
      },
    });

    const persisted = hasPersistedDeskActivations([
      {
        id: 1,
        sessionId,
        role: "assistant",
        content: "ok",
        tokensUsed: 0,
        toolsUsed: ["get_cortex_settings_summary"],
        costUsd: 0,
        costKnown: true,
        ts: 1,
      },
    ]);
    expect(persisted).toEqual(["cortex-settings"]);

    // Legacy persisted skill activation `cortex-settings-readonly` also rehydrates to `cortex-settings`.
    const legacy = hasPersistedDeskActivations([
      {
        id: 2,
        sessionId,
        role: "assistant",
        content: "ok",
        tokensUsed: 0,
        toolsUsed: [],
        costUsd: 0,
        costKnown: true,
        ts: 2,
        trace: {
          reasoningSteps: [],
          toolCalls: [],
          skills: {
            available: 0,
            roots: [],
            pinned: [],
            activations: [{ name: "cortex-settings-readonly", via: "agent" }],
          },
        },
      },
    ]);
    expect(legacy).toEqual(["cortex-settings"]);

    // Fresh instance simulates a server restart.
    const state = new DeskTurnState();
    let evicted = 0;
    const active = await state.prepare(sessionId, "ok go ahead", {
      db,
      evict: async () => {
        evicted += 1;
      },
    });
    expect(active).toEqual(["cortex-runs", "cortex-mcp"]);
    expect(evicted).toBe(0);
    expect(state.packs(sessionId, db)).toEqual(["cortex-runs", "cortex-mcp"]);
  });
});

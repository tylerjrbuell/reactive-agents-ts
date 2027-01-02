import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { Elysia } from "elysia";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent, getGatewayAgent, upsertRun, updateRunStats } from "../db/queries.js";
import { appendChatTurn, getChatSession, listChatSessions } from "../db/chat-queries.js";
import { createAutonomic, updateAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { autonomicsRouter } from "../api/autonomics.js";
import {
  buildBotHomeChatConfig,
  ensureBotHomeSession,
  extractBotPatchFromHomeChatPatch,
  projectBotAutonomousRuns,
} from "../services/bot-home-chat.js";
import { resolveBotDynamicSubAgents } from "../services/autonomics-config.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { createTrigger } from "../services/triggers.js";
import { installResourceEventEmitter } from "../services/resource-events.js";

function makeFakeGateway(): AutonomicsGateway {
  const procs = new Map<string, { agentId: string; running: boolean; lastFiredAt: number | null }>();
  return {
    listProcesses: () => [...procs.values()],
    startProcess: (agentId) => {
      procs.set(agentId, { agentId, running: true, lastFiredAt: null });
    },
    stopProcess: (agentId) => {
      procs.delete(agentId);
    },
    agentRemoved: (agentId) => {
      procs.delete(agentId);
    },
    triggerNow: async (agentId) => ({ runId: `run-${agentId}-manual`, agentId }),
  };
}

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

describe("bot-home-chat (Slice A)", () => {
  it("auto-provisions homeSessionId on createAutonomic and binds 1:1 to AgentConfig + memory", async () => {
    const db = makeDb();
    const gw = makeFakeGateway();

    const created = await createAutonomic(db, gw, {
      id: "research-bot",
      name: "Research Bot",
      provider: "test",
      model: "test-model-v2",
      toolPosture: "read-only",
      strategy: "reactive",
      tierProfile: "mid",
      maxIterations: 7,
      systemPrompt: "You are a diligent research analyst.",
      egress: { allowOutbound: true, allowedHosts: ["api.github.com"] },
      budget: { costLimit: 0.25, tokenLimit: 12000 },
      trigger: { mode: "manual" },
    });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(typeof created.entry.homeSessionId).toBe("string");
    expect(created.entry.homeSessionId!.length).toBeGreaterThan(0);

    const row = getGatewayAgent(db, "research-bot");
    expect(row?.home_session_id).toBe(created.entry.homeSessionId);

    const session = getChatSession(db, created.entry.homeSessionId!);
    expect(session).not.toBeNull();
    expect(session?.stableAgentId).toBe("research-bot");
    expect(session?.agentConfig.provider).toBe("test");
    expect(session?.agentConfig.model).toBe("test-model-v2");
    expect(session?.agentConfig.toolPosture).toBe("read-only");
    expect(session?.agentConfig.strategy).toBe("reactive");
    expect(session?.agentConfig.tierProfile).toBe("mid");
    expect(session?.agentConfig.maxIterations).toBe(7);
    expect(session?.agentConfig.systemPrompt).toBe("You are a diligent research analyst.");
    expect(session?.agentConfig.egress).toEqual({
      allowOutbound: true,
      allowPrivate: false,
      allowedHosts: ["api.github.com"],
    });
    expect(session?.agentConfig.memory).toEqual({ working: true, episodic: true, semantic: true });
    expect(session?.agentConfig.botId).toBe("research-bot");
    db.close();
  });

  it("lazily migrates legacy Bots with NULL home_session_id and is idempotent", async () => {
    const db = makeDb();
    const legacyConfig = {
      provider: "test",
      model: "legacy-model",
      toolPosture: "auto",
      maxIterations: 9,
      systemPrompt: "Legacy bot soul",
      autonomic: {
        manifest: {
          schemaVersion: "1",
          id: "legacy-bot",
          name: "Legacy Bot",
          autonomy: { defaultAction: "allow" },
        },
        trigger: { mode: "manual" },
      },
    };
    createGatewayAgent(db, "legacy-bot", "Legacy Bot", JSON.stringify(legacyConfig), null, "gateway");
    expect(getGatewayAgent(db, "legacy-bot")?.home_session_id).toBeNull();

    const first = ensureBotHomeSession(db, "legacy-bot");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.created).toBe(true);
    expect(first.homeSessionId.length).toBeGreaterThan(0);

    const second = ensureBotHomeSession(db, "legacy-bot");
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.created).toBe(false);
    expect(second.homeSessionId).toBe(first.homeSessionId);

    // Only one chat session was created
    expect(listChatSessions(db).length).toBe(1);
    db.close();
  });

  it("syncs Home Chat session config when updateAutonomic mutates Bot config", async () => {
    const db = makeDb();
    const gw = makeFakeGateway();

    const created = await createAutonomic(db, gw, {
      id: "sync-bot",
      name: "Sync Bot",
      provider: "test",
      model: "model-a",
      toolPosture: "read-only",
      maxIterations: 6,
      systemPrompt: "Soul v1",
      trigger: { mode: "manual" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const homeId = created.entry.homeSessionId!;

    const updated = await updateAutonomic(db, gw, "sync-bot", {
      name: "Sync Bot Renamed",
      model: "model-b",
      toolPosture: "auto",
      strategy: "plan-execute-reflect",
      tierProfile: "large",
      maxIterations: 14,
      systemPrompt: "Soul v2",
      egress: { allowOutbound: false },
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.entry.homeSessionId).toBe(homeId);

    const session = getChatSession(db, homeId);
    expect(session?.name).toBe("Sync Bot Renamed · Home");
    expect(session?.agentConfig.model).toBe("model-b");
    expect(session?.agentConfig.toolPosture).toBe("auto");
    expect(session?.agentConfig.strategy).toBe("plan-execute-reflect");
    expect(session?.agentConfig.tierProfile).toBe("large");
    expect(session?.agentConfig.maxIterations).toBe(14);
    expect(session?.agentConfig.systemPrompt).toBe("Soul v2");
    expect(session?.agentConfig.egress).toEqual({ allowOutbound: false, allowPrivate: false });
    db.close();
  });

  it("executes a real ChatSessionService turn using the Bot's bound AgentConfig", async () => {
    const db = makeDb();
    const gw = makeFakeGateway();

    const created = await createAutonomic(db, gw, {
      id: "chat-bound-bot",
      name: "Chat Bound Bot",
      provider: "test",
      model: "test-model",
      toolPosture: "explicit",
      strategy: "reactive",
      tierProfile: "local",
      maxIterations: 5,
      systemPrompt: "Always answer concisely.",
      egress: { allowOutbound: true, allowedHosts: ["docs.example.com"] },
      trigger: { mode: "manual" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const row = getGatewayAgent(db, "chat-bound-bot")!;
    const cfg = buildBotHomeChatConfig(row);
    expect(cfg.tierProfile).toBe("local");
    expect(cfg.egress).toEqual({
      allowOutbound: true,
      allowPrivate: false,
      allowedHosts: ["docs.example.com"],
    });

    const chatSvc = new ChatSessionService(db);
    try {
      const reply = await chatSvc.chat(created.entry.homeSessionId!, "Hello bot");
      expect(reply.reply.length).toBeGreaterThan(0);
    } finally {
      await chatSvc.disposeAll();
      db.close();
    }
  });

  it("projects autonomous run cards from cortex_runs + triggers while excluding Home Chat turns", async () => {
    const db = makeDb();
    const gw = makeFakeGateway();

    const created = await createAutonomic(db, gw, {
      id: "ops-bot",
      name: "Ops Bot",
      provider: "test",
      model: "test-model",
      trigger: { mode: "schedule", schedule: "0 * * * *" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const homeId = created.entry.homeSessionId!;

    // 1. A normal chat turn run in Home Chat — must be EXCLUDED from autonomous run cards
    const now = Date.now();
    upsertRun(db, "ops-bot", "run-chat-1");
    updateRunStats(db, "run-chat-1", {
      status: "completed",
      completedAt: now - 4750,
      tokensUsed: 100,
      cost: 0.001,
      provider: "test",
      model: "test-model",
    });
    appendChatTurn(db, {
      sessionId: homeId,
      role: "assistant",
      content: "Interactive reply",
      tokensUsed: 100,
      runId: "run-chat-1",
    });

    // 2. A manual autonomous run
    upsertRun(db, "ops-bot", "run-auto-manual");
    updateRunStats(db, "run-auto-manual", {
      status: "completed",
      completedAt: now - 1150,
      tokensUsed: 420,
      cost: 0.012,
      provider: "test",
      model: "test-model",
      debrief: JSON.stringify({ summary: "Checked 4 services; all healthy." }),
    });

    // 3. A trigger-fired autonomous run
    const trig = await Effect.runPromise(
      createTrigger(db, {
        autonomicId: "ops-bot",
        name: "Hourly Health Check",
        kind: "schedule",
        config: { cron: "0 * * * *" },
        promptTemplate: "Check health",
      }),
    );
    expect(trig.ok).toBe(true);
    if (!trig.ok) return;
    upsertRun(db, "ops-bot", "run-auto-trig");
    updateRunStats(db, "run-auto-trig", {
      status: "failed",
      completedAt: now - 80,
      tokensUsed: 310,
      cost: 0.008,
      provider: "test",
      model: "test-model",
      errorMessage: "Timeout contacting staging endpoint",
    });
    db.prepare(
      `INSERT INTO cortex_trigger_firings
         (firing_id, trigger_id, autonomic_id, outcome, reason, event_name, dedupe_key, rendered_prompt, run_id, simulated, created_at)
       VALUES (?, ?, ?, 'fired', 'matched', NULL, NULL, 'Check health', ?, 0, ?)`,
    ).run("fire-1", trig.trigger.id, "ops-bot", "run-auto-trig", Date.now());

    const cards = projectBotAutonomousRuns(db, "ops-bot", 10);
    expect(cards.map((c) => c.runId)).not.toContain("run-chat-1");
    expect(cards.length).toBe(2);

    const trigCard = cards.find((c) => c.runId === "run-auto-trig");
    expect(trigCard?.status).toBe("failed");
    expect(trigCard?.triggerLabel).toBe("Hourly Health Check");
    expect(trigCard?.summary).toContain("Timeout contacting staging endpoint");
    expect(trigCard?.costUsd).toBe(0.008);

    const manualCard = cards.find((c) => c.runId === "run-auto-manual");
    expect(manualCard?.status).toBe("completed");
    expect(manualCard?.triggerLabel).toBe("Scheduled / manual run");
    expect(manualCard?.summary).toContain("Checked 4 services; all healthy.");

    // In-flight Home Chat run (present in cortex_events with session_id = homeSessionId,
    // not yet persisted in cortex_chat_turns) must NEVER leak as a live autonomous run.
    upsertRun(db, "ops-bot", "run-chat-inflight");
    db.prepare(
      `INSERT INTO cortex_events (agent_id, run_id, session_id, seq, ts, type, payload)
       VALUES (?, ?, ?, 1, ?, 'AgentStarted', '{}')`,
    ).run("ops-bot", "run-chat-inflight", homeId, Date.now());
    const cardsWithInflight = projectBotAutonomousRuns(db, "ops-bot", 10);
    expect(cardsWithInflight.map((c) => c.runId)).not.toContain("run-chat-inflight");
    db.close();
  });

  it("GET /api/autonomics/:id/home-chat lazily migrates, emits resource event, and returns autonomousRuns", async () => {
    const db = makeDb();
    const gw = makeFakeGateway();
    const emitted: Array<{ resource: string; action: string | undefined; id: string | undefined }> = [];
    installResourceEventEmitter((resource, action, id) => emitted.push({ resource, action, id }));

    try {
      const legacyConfig = {
        provider: "test",
        autonomic: {
          manifest: { schemaVersion: "1", id: "route-bot", name: "Route Bot", autonomy: { defaultAction: "deny" } },
          trigger: { mode: "manual" },
        },
      };
      createGatewayAgent(db, "route-bot", "Route Bot", JSON.stringify(legacyConfig), null, "gateway");
      const now = Date.now();
      upsertRun(db, "route-bot", "run-r1");
      updateRunStats(db, "run-r1", { status: "completed", completedAt: now, tokensUsed: 88, cost: 0.002, provider: "test" });

      const app = new Elysia().use(autonomicsRouter(db, gw, { db }));
      const res1 = await app.handle(new Request("http://localhost/api/autonomics/route-bot/home-chat"));
      expect(res1.status).toBe(200);
      const body1 = (await res1.json()) as {
        botId: string;
        homeSessionId: string;
        created: boolean;
        autonomousRuns: Array<{ runId: string }>;
      };
      expect(body1.botId).toBe("route-bot");
      expect(body1.created).toBe(true);
      expect(body1.homeSessionId.length).toBeGreaterThan(0);
      expect(body1.autonomousRuns.map((r) => r.runId)).toEqual(["run-r1"]);
      expect(emitted.some((e) => e.resource === "autonomics" && e.id === "route-bot")).toBe(true);

      const res2 = await app.handle(new Request("http://localhost/api/autonomics/route-bot/home-chat"));
      expect(res2.status).toBe(200);
      const body2 = (await res2.json()) as { homeSessionId: string; created: boolean };
      expect(body2.created).toBe(false);
      expect(body2.homeSessionId).toBe(body1.homeSessionId);

      const missing = await app.handle(new Request("http://localhost/api/autonomics/does-not-exist/home-chat"));
      expect(missing.status).toBe(404);
    } finally {
      installResourceEventEmitter(null);
      db.close();
    }
  });

  it("preserves dynamicSubAgents.tools.access: 'read-only' across create, Home Chat config, patch, update, and AgentConfig", async () => {
    const db = makeDb();
    const gw = makeFakeGateway();
    try {
      const created = await createAutonomic(db, gw, {
        id: "scoped-bot",
        name: "Scoped Bot",
        provider: "test",
        toolPosture: "auto",
        dynamicSubAgents: {
          enabled: true,
          maxIterations: 4,
          allowedModels: ["claude-haiku"],
          tools: { access: "read-only", deny: ["mcp/*"] },
        },
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const row = getGatewayAgent(db, "scoped-bot");
      expect(row).not.toBeNull();
      const storedCfg = JSON.parse(row!.config) as Record<string, unknown>;
      const resolved = resolveBotDynamicSubAgents(storedCfg, "scoped-bot");
      expect(resolved).toEqual({
        enabled: true,
        maxIterations: 4,
        allowedModels: ["claude-haiku"],
        tools: { access: "read-only", deny: ["mcp/*"] },
      });

      const homeCfg = buildBotHomeChatConfig(row!);
      expect(homeCfg.dynamicSubAgents).toEqual(resolved);

      // Home Chat quick-bar / config patch must NOT strip tools.access down to boolean `true`
      const botPatch = extractBotPatchFromHomeChatPatch({
        dynamicSubAgents: {
          enabled: true,
          tools: { access: "read-only", allow: ["file-read"] },
        },
      });
      expect(botPatch?.dynamicSubAgents).toEqual({
        enabled: true,
        tools: { access: "read-only", allow: ["file-read"] },
      });

      const updated = await updateAutonomic(db, gw, "scoped-bot", botPatch!);
      expect(updated.ok).toBe(true);
      const updatedRow = getGatewayAgent(db, "scoped-bot");
      const updatedResolved = resolveBotDynamicSubAgents(
        JSON.parse(updatedRow!.config) as Record<string, unknown>,
        "scoped-bot",
      );
      expect(updatedResolved).toEqual({
        enabled: true,
        tools: { access: "read-only", allow: ["file-read"] },
      });
      if (!updatedResolved) return;

      const agentCfg = cortexParamsToAgentConfig({
        provider: "test",
        dynamicSubAgents: updatedResolved,
      });
      expect(agentCfg.dynamicSubAgents).toEqual({
        tools: { access: "read-only", allow: ["file-read"] },
      });
    } finally {
      db.close();
    }
  });
});

// Run: bun run repo test apps/cortex/server/tests/autonomics-chat-tools.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { appendChatTurn, createChatSession } from "../db/chat-queries.js";
import { getGatewayAgent } from "../db/queries.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import {
  AUTONOMICS_TOOL_NAMES,
  AutonomicsTurnState,
  makeAutonomicsChatTools,
  type AutonomicsChatToolsDeps,
} from "../services/autonomics-chat-tools.js";
import type { AutonomicsGateway } from "../services/autonomics.js";
import { normalizeToolSchema } from "../../../../packages/llm-provider/src/schema-utils.js";

function createFakeGateway(): AutonomicsGateway & {
  started: Array<{ agentId: string; schedule: string | null }>;
  stopped: string[];
  removed: string[];
  triggered: Array<{ agentId: string; variableValues?: Record<string, string | number> }>;
  running: Set<string>;
} {
  const started: Array<{ agentId: string; schedule: string | null }> = [];
  const stopped: string[] = [];
  const removed: string[] = [];
  const triggered: Array<{ agentId: string; variableValues?: Record<string, string | number> }> = [];
  const running = new Set<string>();

  return {
    started,
    stopped,
    removed,
    triggered,
    running,
    listProcesses: () => [...running].map((agentId) => ({ agentId, running: true, lastFiredAt: null })),
    startProcess: (agentId, _name, schedule) => {
      started.push({ agentId, schedule });
      running.add(agentId);
    },
    stopProcess: (agentId) => {
      stopped.push(agentId);
      running.delete(agentId);
    },
    agentRemoved: (agentId) => {
      removed.push(agentId);
      running.delete(agentId);
    },
    triggerNow: async (agentId, variableValues) => {
      triggered.push({ agentId, ...(variableValues ? { variableValues } : {}) });
      return { runId: `run-${agentId}-1`, agentId };
    },
  };
}

describe("autonomics chat orchestration tools", () => {
  let db: Database;
  let gateway: ReturnType<typeof createFakeGateway>;
  let mutations: Array<{ action: string; id: string }>;
  let deps: AutonomicsChatToolsDeps;

  const toolByName = (name: string) => {
    const tool = makeAutonomicsChatTools(deps).find((t) => t.definition.name === name);
    if (!tool) throw new Error(`Missing tool: ${name}`);
    return tool;
  };

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const tool = toolByName(name);
    return (await Effect.runPromise(tool.handler(args))) as string;
  };

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
    gateway = createFakeGateway();
    mutations = [];
    deps = {
      db,
      gateway,
      inboxOpts: { db, env: {} },
      onMutated: (ev) => mutations.push(ev),
    };
  });

  afterEach(() => {
    db.close();
  });

  describe("schema & safety metadata", () => {
    it("exposes all 25 expected autonomic + trigger + connector + fleet team + worker + memory tool names", () => {
      const names = makeAutonomicsChatTools(deps).map((t) => t.definition.name);
      expect(names).toEqual([...AUTONOMICS_TOOL_NAMES]);
      expect(names).toEqual([
        "list_autonomics",
        "create_autonomic",
        "update_autonomic",
        "simulate_autonomic_trigger",
        "run_autonomic_now",
        "delete_autonomic",
        "list_triggers",
        "upsert_trigger",
        "toggle_trigger",
        "simulate_trigger",
        "delete_trigger",
        "list_connector_resources",
        "create_connector_trigger",
        "list_fleet_bots",
        "get_bot_team",
        "update_bot_team",
        "delegate_plan",
        "spawn_worker",
        "list_workers",
        "message_worker",
        "stop_worker",
        "clear_completed_workers",
        "pin_memory",
        "tidy_memory",
        "memory_graph",
      ]);
    });

    it("gates delete_autonomic and delete_trigger with requiresApproval: true and high riskLevel", () => {
      for (const name of ["delete_autonomic", "delete_trigger"]) {
        const del = toolByName(name);
        expect(del.definition.requiresApproval).toBe(true);
        expect(del.definition.riskLevel).toBe("high");
        expect(del.definition.mutatesExternalState).toBe(true);
      }
    });

    it("marks read-only tools as non-mutating", () => {
      expect(toolByName("list_autonomics").definition.mutatesExternalState).toBe(false);
      expect(toolByName("simulate_autonomic_trigger").definition.mutatesExternalState).toBe(false);
      expect(toolByName("list_triggers").definition.mutatesExternalState).toBe(false);
      expect(toolByName("simulate_trigger").definition.mutatesExternalState).toBe(false);
    });

    it("every tool passes normalizeToolSchema with zero repairs", () => {
      for (const tool of makeAutonomicsChatTools(deps)) {
        const wire = {
          type: "object",
          properties: Object.fromEntries(
            tool.definition.parameters.map((p) => [
              p.name,
              {
                type: p.type ?? "string",
                description: p.description,
                ...(p.enum ? { enum: p.enum } : {}),
                ...(p.items ? { items: p.items } : {}),
              },
            ]),
          ),
          required: tool.definition.parameters.filter((p) => p.required).map((p) => p.name),
        };
        expect(normalizeToolSchema(wire).repairs).toEqual([]);
      }
    });

    it("keeps schemas flat, concise, enum-hinted, and minimal for local Ollama models", () => {
      const expectedRequired: Record<string, string[]> = {
        list_autonomics: [],
        create_autonomic: ["id", "name"],
        update_autonomic: ["id"],
        simulate_autonomic_trigger: [],
        run_autonomic_now: ["id"],
        delete_autonomic: ["id"],
        list_triggers: [],
        upsert_trigger: ["autonomicId", "name", "kind"],
        toggle_trigger: ["triggerId", "enabled"],
        simulate_trigger: [],
        delete_trigger: ["triggerId"],
        list_connector_resources: ["server"],
        create_connector_trigger: ["autonomicId", "server", "name", "toolName"],
        list_fleet_bots: [],
        get_bot_team: ["botId"],
        update_bot_team: ["botId"],
        delegate_plan: ["botId", "task"],
        spawn_worker: ["parentBotId", "name"],
        list_workers: ["parentBotId"],
        message_worker: ["parentBotId", "workerId", "message"],
        stop_worker: ["parentBotId", "workerId"],
        clear_completed_workers: ["parentBotId"],
        pin_memory: ["agentId", "entryId", "pinned"],
        tidy_memory: ["agentId"],
        memory_graph: ["agentId"],
      };

      for (const tool of makeAutonomicsChatTools(deps)) {
        const params = tool.definition.parameters;
        expect(params.filter((p) => p.required).map((p) => p.name)).toEqual(expectedRequired[tool.definition.name]!);
        for (const p of params) {
          expect(["string", "number", "boolean", "array"]).toContain(p.type);
          if (p.type === "array") expect(p.items).toEqual({ type: "string" });
          expect(p.description.trim().length).toBeGreaterThan(0);
          expect(p.description.length).toBeLessThanOrEqual(140);
        }
      }

      const createParams = toolByName("create_autonomic").definition.parameters;
      const updateParams = toolByName("update_autonomic").definition.parameters;
      expect(createParams.find((p) => p.name === "policyPosture")?.enum).toEqual(["deny", "allow"]);
      expect(createParams.find((p) => p.name === "triggerMode")?.enum).toEqual(["manual", "schedule", "event"]);
      expect(updateParams.find((p) => p.name === "status")?.enum).toEqual(["active", "paused"]);
      expect(updateParams.find((p) => p.name === "policyPosture")?.enum).toEqual(["deny", "allow"]);
      expect(updateParams.find((p) => p.name === "triggerMode")?.enum).toEqual(["manual", "schedule", "event"]);
    });
  });

  describe("list_autonomics & create_autonomic", () => {
    it("lists empty initially, creates a valid scheduled autonomic, and lists it back", async () => {
      const empty = JSON.parse(await call("list_autonomics")) as { autonomics: unknown[] };
      expect(empty.autonomics).toEqual([]);

      const createdRaw = await call("create_autonomic", {
        id: "daily-digest",
        name: "Daily Digest",
        description: "Summarizes overnight events",
        systemPrompt: "Be concise.",
        prompt: "Write today's digest.",
        provider: "ollama",
        model: "qwen3:4b",
        policyPosture: "deny",
        allowedTools: ["web-search"],
        triggerMode: "schedule",
        schedule: "0 9 * * 1-5",
      });
      const created = JSON.parse(createdRaw) as {
        ok: boolean;
        autonomic: {
          id: string;
          status: string;
          provider: string;
          model: string;
          schedule: string;
          policySummary: { defaultAction: string; allowedTools: string[] };
        };
      };
      expect(created.ok).toBe(true);
      expect(created.autonomic.id).toBe("daily-digest");
      expect(created.autonomic.status).toBe("active");
      expect(created.autonomic.provider).toBe("ollama");
      expect(created.autonomic.model).toBe("qwen3:4b");
      expect(created.autonomic.schedule).toBe("0 9 * * 1-5");
      expect(created.autonomic.policySummary.defaultAction).toBe("deny");
      expect(created.autonomic.policySummary.allowedTools).toEqual(["web-search"]);
      expect(mutations).toEqual([{ action: "create", id: "daily-digest" }]);

      // Persisted in cortex_agents
      expect(getGatewayAgent(db, "daily-digest")?.schedule).toBe("0 9 * * 1-5");

      const list = JSON.parse(await call("list_autonomics")) as {
        autonomics: Array<{ id: string; status: string; provider: string; model: string; schedule: string }>;
      };
      expect(list.autonomics).toHaveLength(1);
      expect(list.autonomics[0]).toMatchObject({
        id: "daily-digest",
        status: "active",
        provider: "ollama",
        model: "qwen3:4b",
        schedule: "0 9 * * 1-5",
      });
    });

    it("rejects invalid cron expressions without persisting", async () => {
      const out = await call("create_autonomic", {
        id: "bad-cron",
        name: "Bad Cron",
        triggerMode: "schedule",
        schedule: "not-a-cron",
      });
      expect(out.startsWith("error:")).toBe(true);
      expect(out).toMatch(/cron/i);
      expect(getGatewayAgent(db, "bad-cron")).toBeNull();
      expect(mutations).toEqual([]);
    });

    it("rejects invalid BotHome manifest via compileBotHomePolicy", async () => {
      const out = await call("create_autonomic", {
        id: "bad-policy",
        name: "Bad Policy",
        policyPosture: "allow",
        requireApprovalTools: ["shell-execute"],
        manifestJson: JSON.stringify({
          schemaVersion: "99.0.0",
          autonomy: { defaultAction: "invalid-action" },
        }),
      });
      expect(out.startsWith("error:")).toBe(true);
      expect(getGatewayAgent(db, "bad-policy")).toBeNull();
      expect(mutations).toEqual([]);
    });
  });

  describe("update_autonomic (modify, pause, enable)", () => {
    beforeEach(async () => {
      await call("create_autonomic", {
        id: "watcher",
        name: "Watcher",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        triggerMode: "manual",
      });
      mutations.length = 0;
    });

    it("updates instructions, model, trigger schedule, and pauses/enables", async () => {
      const updated = JSON.parse(
        await call("update_autonomic", {
          id: "watcher",
          prompt: "Check alerts.",
          provider: "ollama",
          model: "qwen3:14b",
          triggerMode: "schedule",
          schedule: "*/15 * * * *",
          enabled: false,
        }),
      ) as { ok: boolean; autonomic: { status: string; provider: string; model: string; schedule: string; prompt: string } };

      expect(updated.ok).toBe(true);
      expect(updated.autonomic.status).toBe("paused");
      expect(updated.autonomic.provider).toBe("ollama");
      expect(updated.autonomic.model).toBe("qwen3:14b");
      expect(updated.autonomic.schedule).toBe("*/15 * * * *");
      expect(updated.autonomic.prompt).toBe("Check alerts.");
      expect(gateway.running.has("watcher")).toBe(false);

      const enabled = JSON.parse(
        await call("update_autonomic", { id: "watcher", enabled: true }),
      ) as { ok: boolean; autonomic: { status: string } };
      expect(enabled.ok).toBe(true);
      expect(enabled.autonomic.status).toBe("active");
      expect(gateway.running.has("watcher")).toBe(true);
      expect(mutations).toEqual([
        { action: "update", id: "watcher" },
        { action: "update", id: "watcher" },
      ]);
    });
  });

  describe("simulate_autonomic_trigger", () => {
    it("runs a read-only zero-token dry-run via simulateBotInboxTriggers", async () => {
      const res = JSON.parse(
        await call("simulate_autonomic_trigger", { ruleId: "rule-1", maxSamples: 3 }),
      ) as { readOnly: boolean; ruleId: string; eventCount: number; simulation: unknown };

      expect(res.readOnly).toBe(true);
      expect(res.ruleId).toBe("rule-1");
      expect(res.eventCount).toBe(0);
      expect(res.simulation).toBeTruthy();
      expect(mutations).toEqual([]);
    });
  });

  describe("run_autonomic_now & delete_autonomic", () => {
    beforeEach(async () => {
      await call("create_autonomic", {
        id: "runner",
        name: "Runner",
        triggerMode: "manual",
      });
      mutations.length = 0;
    });

    it("triggers a manual run via gateway.triggerNow", async () => {
      const res = JSON.parse(
        await call("run_autonomic_now", { id: "runner", variableValuesJson: JSON.stringify({ topic: "ai" }) }),
      ) as { triggered: boolean; runId: string; agentId: string };

      expect(res.triggered).toBe(true);
      expect(res.runId).toBe("run-runner-1");
      expect(res.agentId).toBe("runner");
      expect(gateway.triggered).toEqual([{ agentId: "runner", variableValues: { topic: "ai" } }]);
      expect(mutations).toEqual([{ action: "run", id: "runner" }]);
    });

    it("deletes an autonomic when invoked after approval", async () => {
      const res = JSON.parse(await call("delete_autonomic", { id: "runner" })) as {
        deleted: boolean;
        id: string;
      };
      expect(res).toEqual({ deleted: true, id: "runner" });
      expect(getGatewayAgent(db, "runner")).toBeNull();
      expect(gateway.removed).toEqual(["runner"]);
      expect(mutations).toEqual([{ action: "delete", id: "runner" }]);
    });
  });

  describe("AutonomicsTurnState sticky activation", () => {
    it("stays featherweight on casual sessions, stays sticky on follow-ups, and resets on forget", async () => {
      const state = new AutonomicsTurnState();
      let evictions = 0;
      const evict = async () => { evictions += 1; };

      // Casual brand-new session
      expect(await state.prepare("casual", {}, "Hello, what time is it?", { attached: true, evict })).toBe(false);
      expect(state.has("casual")).toBe(false);
      expect(evictions).toBe(0);

      // Activate on orchestration intent
      expect(await state.prepare("orch", {}, "Create an autonomic for daily news", { attached: true, evict })).toBe(true);
      expect(state.has("orch")).toBe(true);
      expect(evictions).toBe(1);

      // Follow-up reply without "autonomic" stays sticky with no extra eviction
      expect(await state.prepare("orch", {}, "Use ollama/qwen3:latest, every hour", { attached: true, evict })).toBe(true);
      expect(state.has("orch")).toBe(true);
      expect(evictions).toBe(1);

      // Forget clears sticky state
      state.forget("orch");
      expect(state.has("orch")).toBe(false);
      expect(await state.prepare("orch", {}, "What is 2 + 2?", { attached: true, evict })).toBe(false);
      expect(evictions).toBe(1);
    });

    it("detaches sticky state when autonomics deps are unattached", async () => {
      const state = new AutonomicsTurnState();
      let evictions = 0;
      const evict = async () => { evictions += 1; };

      expect(await state.prepare("s1", {}, "List my autonomics", { attached: true, evict })).toBe(true);
      expect(await state.prepare("s1", {}, "Use ollama/qwen3:latest", { attached: false, evict })).toBe(false);
      expect(state.has("s1")).toBe(false);
      expect(evictions).toBe(2);
    });

    it("rehydrates sticky state after restart when persisted history shows cortex-orchestration or autonomics tools", async () => {
      const sSkill = await createChatSession(db, { agentConfig: { provider: "test" } });
      appendChatTurn(db, { sessionId: sSkill, role: "user", content: "Help me set up a workflow", tokensUsed: 0 });
      appendChatTurn(db, {
        sessionId: sSkill,
        role: "assistant",
        content: "Loaded skill.",
        tokensUsed: 10,
        trace: {
          reasoningSteps: [],
          toolCalls: [],
          skills: {
            activations: [{ name: "cortex-orchestration", via: "agent" }],
            pinned: [],
            available: 1,
            roots: [],
          },
        },
      });

      const sPinned = await createChatSession(db, { agentConfig: { provider: "test" } });
      appendChatTurn(db, {
        sessionId: sPinned,
        role: "assistant",
        content: "Pinned.",
        tokensUsed: 5,
        trace: {
          reasoningSteps: [],
          toolCalls: [],
          skills: {
            activations: [],
            pinned: ["cortex-orchestration"],
            available: 1,
            roots: [],
          },
        },
      });

      const sToolUsed = await createChatSession(db, { agentConfig: { provider: "test" } });
      appendChatTurn(db, {
        sessionId: sToolUsed,
        role: "assistant",
        content: "Listed.",
        tokensUsed: 5,
        toolsUsed: ["list_autonomics"],
      });

      const sToolCall = await createChatSession(db, { agentConfig: { provider: "test" } });
      appendChatTurn(db, {
        sessionId: sToolCall,
        role: "assistant",
        content: "Created.",
        tokensUsed: 5,
        trace: {
          reasoningSteps: [],
          toolCalls: [{ id: "tc-1", name: "create_autonomic", status: "done", iteration: 0 }],
        },
      });

      const sCasual = await createChatSession(db, { agentConfig: { provider: "test" } });
      appendChatTurn(db, { sessionId: sCasual, role: "user", content: "What is 2 + 2?", tokensUsed: 0 });
      appendChatTurn(db, { sessionId: sCasual, role: "assistant", content: "4", tokensUsed: 2 });

      // Simulate server restart with a brand-new empty AutonomicsTurnState instance.
      const restarted = new AutonomicsTurnState();
      expect(restarted.has(sSkill, db)).toBe(true);
      expect(restarted.has(sPinned, db)).toBe(true);
      expect(restarted.has(sToolUsed, db)).toBe(true);
      expect(restarted.has(sToolCall, db)).toBe(true);
      expect(restarted.has(sCasual, db)).toBe(false);

      // Follow-up turn without mentioning "autonomic" stays active after restart.
      let evictions = 0;
      expect(
        await restarted.prepare(sSkill, {}, "Use ollama/qwen3:latest every hour", {
          attached: true,
          db,
          evict: async () => { evictions += 1; },
        }),
      ).toBe(true);
      expect(evictions).toBe(0);
    });
  });

  describe("ChatSessionService wiring (end to end, test provider)", () => {
    it("registers autonomics tools when agentControl is true and autonomicsControl is attached", async () => {
      const svc = new ChatSessionService(db);
      svc.attachAutonomicsControl(deps);
      try {
        const TASK = `${"Please keep this conversation going with a long preamble. ".repeat(6)}create a daily autonomic`;
        const scenario = [
          {
            toolCall: {
              name: "create_autonomic",
              args: {
                id: "chat-bot",
                name: "Chat Bot",
                triggerMode: "schedule",
                schedule: "0 8 * * *",
              },
            },
          },
          { text: "Created chat-bot." },
        ];
        const sid = await svc.createSession({
          name: "auto-ctl",
          agentConfig: {
            provider: "test",
            model: "test-model",
            strategy: "reactive",
            maxIterations: 6,
            agentControl: true,
            testScenario: scenario,
          },
        });
        for await (const _ of svc.chatStream(sid, TASK)) void _;
        expect(getGatewayAgent(db, "chat-bot")?.schedule).toBe("0 8 * * *");
      } finally {
        await svc.disposeAll();
      }
    }, 30_000);

    it("inherits active chat session provider when create_autonomic omits provider and keeps provider/model coherent on update", async () => {
      const chatTools = makeAutonomicsChatTools({
        ...deps,
        defaultProvider: "ollama",
        defaultModel: "mimo-v2.6:latest",
      });
      const invoke = async (name: string, args: Record<string, unknown>) => {
        const tool = chatTools.find((t) => t.definition.name === name);
        if (!tool) throw new Error(`Missing tool: ${name}`);
        return (await Effect.runPromise(tool.handler(args))) as string;
      };

      const createdRaw = await invoke("create_autonomic", {
        id: "crypto-bot-test",
        name: "crypto-bot-test",
        prompt: "Find the price of xrp.",
        triggerMode: "schedule",
        schedule: "0 */5 * * *",
        policyPosture: "allow",
        allowedTools: ["web-search"],
      });
      const created = JSON.parse(createdRaw) as {
        ok: boolean;
        autonomic: { provider: string; model: string | null };
      };
      expect(created.ok).toBe(true);
      expect(created.autonomic.provider).toBe("ollama");

      const updatedRaw = await invoke("update_autonomic", {
        id: "crypto-bot-test",
        model: "qwen3:8b",
      });
      const updated = JSON.parse(updatedRaw) as {
        ok: boolean;
        autonomic: { provider: string; model: string };
      };
      expect(updated.ok).toBe(true);
      expect(updated.autonomic.provider).toBe("ollama");
      expect(updated.autonomic.model).toBe("qwen3:8b");

      // Even if a pre-existing row had stale provider="anthropic", changing model to qwen3:8b without provider fixes it.
      const staleCreated = JSON.parse(
        await call("create_autonomic", {
          id: "stale-anthropic-bot",
          name: "Stale Bot",
        }),
      ) as { autonomic: { provider: string } };
      expect(staleCreated.autonomic.provider).toBe("anthropic");
      const healed = JSON.parse(
        await call("update_autonomic", {
          id: "stale-anthropic-bot",
          model: "qwen3:8b",
        }),
      ) as { ok: boolean; autonomic: { provider: string; model: string } };
      expect(healed.ok).toBe(true);
      expect(healed.autonomic.provider).toBe("ollama");
      expect(healed.autonomic.model).toBe("qwen3:8b");

      // Explicit mismatched provider+model is rejected clearly instead of silently saved broken.
      const mismatch = await invoke("create_autonomic", {
        id: "mismatch-bot",
        name: "Mismatch Bot",
        provider: "anthropic",
        model: "qwen3:8b",
      });
      expect(mismatch).toContain("provider-model-mismatch");
      expect(getGatewayAgent(db, "mismatch-bot")).toBeNull();
    });
  });

  describe("multi-trigger chat parity tools", () => {
    it("creates, lists, toggles, simulates (0 tokens), and deletes triggers via shared services/triggers.ts", async () => {
      await call("create_autonomic", {
        id: "triage-bot",
        name: "Triage Bot",
        provider: "anthropic",
      });

      const createdRaw = await call("upsert_trigger", {
        id: "triage-pr-open",
        autonomicId: "triage-bot",
        name: "PR Opened Rule",
        kind: "event",
        eventName: "github.pr.opened",
        matchersJson: JSON.stringify({
          logic: "and",
          conditions: [{ field: "draft", op: "eq", value: false }],
        }),
        cooldownSeconds: 60,
        promptTemplate: "Review PR #{{event.payload.number}}",
      });
      const created = JSON.parse(createdRaw) as { ok: boolean; trigger: { id: string; enabled: boolean } };
      expect(created.ok).toBe(true);
      expect(created.trigger.id).toBe("triage-pr-open");
      expect(created.trigger.enabled).toBe(true);

      const listRaw = await call("list_triggers", { autonomicId: "triage-bot" });
      const listed = JSON.parse(listRaw) as { triggers: Array<{ id: string }> };
      expect(listed.triggers.map((t) => t.id)).toContain("triage-pr-open");

      const simMatchRaw = await call("simulate_trigger", {
        triggerId: "triage-pr-open",
        sampleEventName: "github.pr.opened",
        samplePayloadJson: JSON.stringify({ draft: false, number: 77 }),
      });
      const simMatch = JSON.parse(simMatchRaw) as { matched: boolean; tokensUsed: number; renderedPrompt: string };
      expect(simMatch.matched).toBe(true);
      expect(simMatch.tokensUsed).toBe(0);
      expect(simMatch.renderedPrompt).toBe("Review PR #77");

      const toggledRaw = await call("toggle_trigger", { triggerId: "triage-pr-open", enabled: false });
      const toggled = JSON.parse(toggledRaw) as { ok: boolean; trigger: { enabled: boolean } };
      expect(toggled.ok).toBe(true);
      expect(toggled.trigger.enabled).toBe(false);

      const simDisabledRaw = await call("simulate_trigger", {
        triggerId: "triage-pr-open",
        sampleEventName: "github.pr.opened",
        samplePayloadJson: JSON.stringify({ draft: false, number: 77 }),
      });
      const simDisabled = JSON.parse(simDisabledRaw) as { matched: boolean; outcome: string };
      expect(simDisabled.matched).toBe(false);
      expect(simDisabled.outcome).toBe("disabled");

      const delRaw = await call("delete_trigger", { triggerId: "triage-pr-open" });
      const deleted = JSON.parse(delRaw) as { deleted: boolean; id: string };
      expect(deleted.deleted).toBe(true);
      expect(deleted.id).toBe("triage-pr-open");
    });
  });
});

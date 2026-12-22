// Run: bun run repo test apps/cortex/server/tests/orchestrator-home-chat-r3.test.ts
/**
 * Pin tests for Root Cause R3 (Item 242):
 * 1. Orchestrator archetype / role persistence (`role: "orchestrator"`) + legacy resolution.
 * 2. Orchestrator Home Chat attaches full Cortex orchestration + worker tools on turn 1
 *    without keyword gating, and offers `cortex-orchestration` in the run's skill catalog.
 * 3. Offer-Truthfulness Invariant: plain specialist / non-orchestration chats without
 *    orchestration tools do NOT offer `cortex-orchestration` in the run's skill catalog.
 * 4. Live `AutonomicsTurnState`: emitting `SkillActivated` for `cortex-orchestration` sets
 *    `active` immediately in memory and evicts the cached agent so turn 2 attaches tools
 *    without a server restart.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { discoverSkills } from "@reactive-agents/reactive-intelligence";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent, getGatewayAgent } from "../db/queries.js";
import { getChatSession } from "../db/chat-queries.js";
import { createAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { buildBotHomeChatConfig, ensureBotHomeSession } from "../services/bot-home-chat.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { cortexAgentBuilder, type BuildCortexAgentParams } from "../services/build-cortex-agent.js";
import {
  AutonomicsTurnState,
  type AutonomicsChatToolsDeps,
} from "../services/autonomics-chat-tools.js";
import { CORTEX_ORCHESTRATION_SKILL_NAME } from "../services/cortex-orchestration-skill.js";
import { recordSkillActivity } from "../services/chat-turn-skills.js";
import type { AgentEvent } from "@reactive-agents/core";

function createFakeGateway(): AutonomicsGateway {
  const running = new Set<string>();
  return {
    listProcesses: () => [...running].map((agentId) => ({ agentId, running: true, lastFiredAt: null })),
    startProcess: (agentId) => { running.add(agentId); },
    stopProcess: (agentId) => { running.delete(agentId); },
    agentRemoved: (agentId) => { running.delete(agentId); },
    triggerNow: async (agentId) => ({ runId: `run-${agentId}-1`, agentId }),
  };
}

type ChatParamsOf = (
  sessionId: string,
  cfg: Record<string, unknown>,
  stableAgentId: string | undefined,
) => BuildCortexAgentParams;

async function offeredSkillNamesFor(params: BuildCortexAgentParams): Promise<string[]> {
  const builtConfig = (await cortexAgentBuilder(params)).toConfig();
  const skills = builtConfig.skills;
  if (!skills) return [];
  const root = builtConfig.tools?.workspace ?? process.cwd();
  const discovered = discoverSkills(root, skills.paths ?? [], {
    ...(builtConfig.agentId ? { agentId: builtConfig.agentId } : {}),
    global: skills.global === true,
    ...(skills.workspace === false ? { workspace: false } : {}),
  });
  return discovered.skills.map((s) => s.name);
}

describe("Root Cause R3 — Orchestrator role, turn-1 tools, offer truthfulness & live SkillActivated", () => {
  let db: Database;
  let svc: ChatSessionService;
  let gateway: AutonomicsGateway;
  let deps: AutonomicsChatToolsDeps;
  let emptyWs: string;

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
    gateway = createFakeGateway();
    deps = { db, gateway, inboxOpts: { db, env: {} } };
    svc = new ChatSessionService(db);
    svc.attachAutonomicsControl(deps);
    emptyWs = mkdtempSync(join(tmpdir(), "cortex-r3-ws-"));
  });

  afterEach(async () => {
    await svc.disposeAll();
    db.close();
    rmSync(emptyWs, { recursive: true, force: true });
  });

  const paramsOf = (sessionId: string): BuildCortexAgentParams => {
    const row = getChatSession(db, sessionId)!;
    return (svc as unknown as { buildChatAgentParams: ChatParamsOf }).buildChatAgentParams(
      sessionId,
      row.agentConfig,
      row.stableAgentId,
    );
  };

  it("persists role: orchestrator on createAutonomic and maps Home Chat to botRole orchestrator + dynamicSubAgents", async () => {
    const created = await createAutonomic(db, gateway, {
      id: "mission-lead",
      name: "Mission Lead",
      provider: "test",
      model: "test-model",
      role: "orchestrator",
      toolPosture: "auto",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.entry.role).toBe("orchestrator");
    expect(created.entry.dynamicSubAgents).toBe(true);

    const row = getGatewayAgent(db, "mission-lead")!;
    const homeCfg = buildBotHomeChatConfig(row);
    expect(homeCfg.botRole).toBe("orchestrator");
    expect(homeCfg.dynamicSubAgents).toEqual({ enabled: true });
  });

  it("resolves legacy orchestrator bots (id 'orchestrator' or archetype 'orchestrator' without role) without breaking specialists", () => {
    createGatewayAgent(
      db,
      "orchestrator",
      "Orchestrator",
      JSON.stringify({
        provider: "test",
        toolPosture: "auto",
        autonomic: { manifest: { schemaVersion: 1, id: "orchestrator", name: "Orchestrator" }, trigger: { mode: "manual" } },
      }),
      null,
      "gateway",
    );
    const legacyRow = getGatewayAgent(db, "orchestrator")!;
    const legacyCfg = buildBotHomeChatConfig(legacyRow);
    expect(legacyCfg.botRole).toBe("orchestrator");
    expect(legacyCfg.dynamicSubAgents).toEqual({ enabled: true });

    // Explicit specialist must stay specialist even if id is "orchestrator-helper"
    createGatewayAgent(
      db,
      "pr-reviewer",
      "PR Reviewer",
      JSON.stringify({
        provider: "test",
        role: "specialist",
        toolPosture: "read-only",
        autonomic: { manifest: { schemaVersion: 1, id: "pr-reviewer", name: "PR Reviewer" }, trigger: { mode: "manual" } },
      }),
      null,
      "gateway",
    );
    const specialistCfg = buildBotHomeChatConfig(getGatewayAgent(db, "pr-reviewer")!);
    expect(specialistCfg.botRole).toBe("specialist");
    expect(specialistCfg.dynamicSubAgents).toBeUndefined();
  });

  it("turn-1 Orchestrator Home Chat attaches create_autonomic + worker tools and offers cortex-orchestration for 'make a github PR bot that is triggered by pull requests'", async () => {
    const created = await createAutonomic(db, gateway, {
      id: "mission-orchestrator",
      name: "Mission Orchestrator",
      provider: "test",
      model: "test-model",
      role: "orchestrator",
      toolPosture: "auto",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const ensured = ensureBotHomeSession(db, "mission-orchestrator");
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;

    await svc.updateSessionConfig(ensured.homeSessionId, { workspace: emptyWs });

    // Run a zero-token scripted turn 1 with the exact R3 prompt that missed the old keyword regex.
    const events: { _tag: string }[] = [];
    for await (const ev of svc.chatStream(
      ensured.homeSessionId,
      "make a github PR bot that is triggered by pull requests",
    )) {
      events.push(ev);
    }
    expect(events.some((e) => e._tag === "StreamCompleted")).toBe(true);

    const params = paramsOf(ensured.homeSessionId);
    const extraToolNames = (params.extraTools ?? []).map((t) => t.definition.name);
    expect(extraToolNames).toContain("create_autonomic");
    expect(extraToolNames).toContain("upsert_trigger");
    expect(extraToolNames).toContain("spawn_worker");

    const offeredSkills = await offeredSkillNamesFor(params);
    expect(offeredSkills).toContain(CORTEX_ORCHESTRATION_SKILL_NAME);
  });

  it("Offer-Truthfulness Invariant: plain specialist Home Chat without orchestration tools does NOT offer cortex-orchestration", async () => {
    const created = await createAutonomic(db, gateway, {
      id: "docs-specialist",
      name: "Docs Specialist",
      provider: "test",
      model: "test-model",
      role: "specialist",
      toolPosture: "read-only",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const ensured = ensureBotHomeSession(db, "docs-specialist");
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;

    await svc.updateSessionConfig(ensured.homeSessionId, { workspace: emptyWs });

    const params = paramsOf(ensured.homeSessionId);
    const extraToolNames = (params.extraTools ?? []).map((t) => t.definition.name);
    expect(extraToolNames).not.toContain("create_autonomic");

    const offeredSkills = await offeredSkillNamesFor(params);
    expect(offeredSkills).not.toContain(CORTEX_ORCHESTRATION_SKILL_NAME);
  });

  it("live SkillActivated for cortex-orchestration sets AutonomicsTurnState.active immediately in memory without restart", async () => {
    const turnState = new AutonomicsTurnState();
    const sessionId = await svc.createSession({
      agentConfig: { provider: "test", model: "test-model", enableTools: true, workspace: emptyWs },
    });

    // Turn 1 hydrates from empty DB (marks session as hydrated = true, active = false)
    expect(turnState.isAutonomicsActive(sessionId, db)).toBe(false);

    // Live SkillActivated arrives during Turn 1
    expect(turnState.markAutonomicsActive(sessionId)).toBe(true);
    expect(turnState.isAutonomicsActive(sessionId, db)).toBe(true);

    // Turn 2 with a non-keyword follow-up ("Yes go with option A") stays active without restart
    let evicted = false;
    const active = await turnState.prepare(sessionId, {}, "Yes go with option A", {
      attached: true,
      db,
      evict: async () => { evicted = true; },
    });
    expect(active).toBe(true);
    expect(evicted).toBe(false);
  });

  it("recordSkillActivity notifies onSkillActivated immediately when SkillActivated fires", async () => {
    let listener: ((event: AgentEvent) => void) | undefined;
    const fakeAgent = {
      subscribe: async (fn: (event: AgentEvent) => void) => {
        listener = fn;
        return () => { listener = undefined; };
      },
    };
    const turnState = new AutonomicsTurnState();
    const sessionId = "live-session-r3";
    const evictAfterTurn = new Set<string>();

    const { unsubscribe } = await recordSkillActivity(fakeAgent, {
      onSkillActivated: (skillName) => {
        if (skillName.toLowerCase() === CORTEX_ORCHESTRATION_SKILL_NAME && turnState.markAutonomicsActive(sessionId)) {
          evictAfterTurn.add(sessionId);
        }
      },
    });
    try {
      expect(turnState.isAutonomicsActive(sessionId, db)).toBe(false);
      listener?.({
        _tag: "SkillActivated",
        skillName: CORTEX_ORCHESTRATION_SKILL_NAME,
        version: 1,
        trigger: "model",
        iteration: 1,
        confidence: "high",
      });
      expect(turnState.isAutonomicsActive(sessionId, db)).toBe(true);
      expect(evictAfterTurn.has(sessionId)).toBe(true);
    } finally {
      unsubscribe();
    }
  });
});

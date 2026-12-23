// Run: bun run repo test apps/cortex/server/tests/cortex-orchestration-skill.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { getChatSession, getChatTurns } from "../db/chat-queries.js";
import { getGatewayAgent } from "../db/queries.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import type { BuildCortexAgentParams } from "../services/build-cortex-agent.js";
import {
  AUTONOMICS_SYSTEM_LINE,
  AUTONOMICS_TOOL_NAMES,
  composeChatControlExtensions,
  makeAutonomicsChatTools,
  resolveChatOrchestrationSkills,
  type AutonomicsChatToolsDeps,
} from "../services/autonomics-chat-tools.js";
import { isReadOnlyTool } from "@reactive-agents/tools";
import {
  CORTEX_ORCHESTRATION_CATALOG_MAX_TOKENS,
  CORTEX_ORCHESTRATION_SKILL_NAME,
  composeAutonomicsTurnSkills,
  cortexOrchestrationSkillDir,
  cortexOrchestrationSkillFile,
  isAutonomicsOrchestrationIntent,
  loadCortexOrchestrationSkillCatalog,
  shouldAttachAutonomicsForTurn,
  withCortexOrchestrationSkill,
} from "../services/cortex-orchestration-skill.js";
import { discoverSkillDirectoryPaths } from "../services/skill-directories.js";
import { parseSKILLmd } from "@reactive-agents/reactive-intelligence";
import type { AutonomicsGateway } from "../services/autonomics.js";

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

describe("cortex-orchestration bundled skill (Layer 1 & 2)", () => {
  it("parses via parseSKILLmd with compact catalog footprint (<250 tokens)", () => {
    const file = cortexOrchestrationSkillFile();
    const parsed = parseSKILLmd(file);
    expect(parsed).not.toBeNull();
    expect(parsed?.name).toBe(CORTEX_ORCHESTRATION_SKILL_NAME);

    const catalog = loadCortexOrchestrationSkillCatalog(file);
    expect(catalog).not.toBeNull();
    expect(catalog!.catalogTokens).toBeGreaterThan(0);
    expect(catalog!.catalogTokens).toBeLessThan(CORTEX_ORCHESTRATION_CATALOG_MAX_TOKENS);
    // Keep body compact and local-model friendly too
    expect(catalog!.bodyTokens).toBeLessThan(450);
  });

  it("lists all 6 flat chat tools before rax CLI and warns against inventing shell/rax", () => {
    const parsed = parseSKILLmd(cortexOrchestrationSkillFile())!;
    const body = parsed.instructions;
    const raxIdx = body.indexOf("rax agent-context");
    expect(raxIdx).toBeGreaterThan(-1);
    for (const name of AUTONOMICS_TOOL_NAMES) {
      const idx = body.indexOf(name);
      expect(idx).toBeGreaterThan(-1);
      expect(idx).toBeLessThan(raxIdx);
    }
    expect(body).toContain("Never invent or call `shell`/`rax` unless `shell-execute` is actually in your tool list.");
  });

  it("documents CLI commands, all 6 flat chat tools, and delete approval safety", () => {
    const parsed = parseSKILLmd(cortexOrchestrationSkillFile())!;
    expect(parsed.instructions).toContain("rax agent-context");
    expect(parsed.instructions).toContain("rax autonomic");
    expect(parsed.instructions).toContain("rax bot");
    for (const name of AUTONOMICS_TOOL_NAMES) {
      expect(parsed.instructions).toContain(name);
    }
    expect(parsed.instructions).toMatch(/approval/i);
  });

  it("is discoverable via Cortex skill directory scanning", () => {
    const discovered = discoverSkillDirectoryPaths();
    expect(discovered.some((p) => p.endsWith(".agents/skills"))).toBe(true);
  });
});

describe("progressive-disclosure intent routing", () => {
  it("returns false for casual chat turns (no orchestration bloat)", () => {
    const casual = [
      "",
      "Hello!",
      "How are you today?",
      "Summarize this email thread for me.",
      "Write a Python function to sort a list.",
      "Explain autonomy in moral philosophy.",
      "What is the capital of France?",
    ];
    for (const msg of casual) {
      expect(isAutonomicsOrchestrationIntent(msg)).toBe(false);
    }
  });

  it("returns true for natural-language autonomic orchestration requests", () => {
    const orchestration = [
      "List my autonomics",
      "Create a daily autonomic that summarizes news at 9am",
      "Update the watcher autonomic to pause it",
      "Simulate the trigger rule for my digest autonomic",
      "Run the morning-digest autonomic now",
      "Delete the old-bot autonomic",
      "Show active autonomics",
      "Create a cron schedule for a daily report",
      "Use list_autonomics to inspect status",
      "Activate cortex-orchestration",
    ];
    for (const msg of orchestration) {
      expect(isAutonomicsOrchestrationIntent(msg)).toBe(true);
    }
  });

  it("gates attachment on attached deps, respects /agent override, and supports skill pins", () => {
    expect(
      shouldAttachAutonomicsForTurn({
        message: "Create an autonomic",
        agentControl: false,
        attached: false,
      }),
    ).toBe(false);
    expect(
      shouldAttachAutonomicsForTurn({
        message: "Just chatting",
        agentControl: true,
        attached: true,
      }),
    ).toBe(true);
    expect(
      shouldAttachAutonomicsForTurn({
        message: "Help me set this up",
        agentControl: false,
        pinnedSkills: [CORTEX_ORCHESTRATION_SKILL_NAME],
        attached: true,
      }),
    ).toBe(true);
    expect(
      shouldAttachAutonomicsForTurn({
        message: "Use ollama/qwen3:latest, every hour",
        agentControl: false,
        alreadyActive: true,
        attached: true,
      }),
    ).toBe(true);
    expect(
      shouldAttachAutonomicsForTurn({
        message: "Use ollama/qwen3:latest, every hour",
        agentControl: false,
        alreadyActive: true,
        attached: false,
      }),
    ).toBe(false);
    expect(
      shouldAttachAutonomicsForTurn({
        message: "Tell me a joke",
        agentControl: false,
        attached: true,
      }),
    ).toBe(false);
  });

  it("composes bundled skill paths and per-turn pins without duplicates", () => {
    const dir = cortexOrchestrationSkillDir();
    const withPath = withCortexOrchestrationSkill({ paths: [] }, { pin: false });
    expect(withPath.paths).toEqual([dir]);
    expect(withPath.activate).toBeUndefined();

    const withPin = withCortexOrchestrationSkill(withPath, { pin: true });
    expect(withPin.paths).toEqual([dir]);
    expect(withPin.activate).toEqual([CORTEX_ORCHESTRATION_SKILL_NAME]);

    expect(composeAutonomicsTurnSkills([], false)).toEqual([]);
    expect(composeAutonomicsTurnSkills([], true)).toEqual([CORTEX_ORCHESTRATION_SKILL_NAME]);
    expect(composeAutonomicsTurnSkills([CORTEX_ORCHESTRATION_SKILL_NAME], true)).toEqual([
      CORTEX_ORCHESTRATION_SKILL_NAME,
    ]);
  });
});

describe("progressive disclosure in composeChatControlExtensions & ChatSessionService", () => {
  let db: Database;
  let deps: AutonomicsChatToolsDeps;

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
    deps = { db, gateway: createFakeGateway(), inboxOpts: { db, env: {} } };
  });

  afterEach(() => {
    db.close();
  });

  it("keeps normal chat turns featherweight (0 autonomics tools, no system line)", () => {
    const ext = composeChatControlExtensions({
      sessionId: "s-1",
      agentControl: false,
      autonomicsOnDemand: false,
      sessionControl: undefined,
      autonomicsControl: deps,
    });
    expect(ext.extraTools).toEqual([]);
    expect(ext.systemLines).toEqual([]);
  });

  it("attaches all 6 flat tools on demand and keeps delete_autonomic approval-gated", () => {
    const ext = composeChatControlExtensions({
      sessionId: "s-1",
      agentControl: false,
      autonomicsOnDemand: true,
      sessionControl: undefined,
      autonomicsControl: deps,
    });
    expect(ext.extraTools.map((t) => t.definition.name)).toEqual([...AUTONOMICS_TOOL_NAMES]);
    expect(ext.systemLines).toEqual([AUTONOMICS_SYSTEM_LINE]);

    const del = makeAutonomicsChatTools(deps).find((t) => t.definition.name === "delete_autonomic")!;
    expect(del.definition.requiresApproval).toBe(true);
    expect(del.definition.riskLevel).toBe("high");
  });

  it("preserves /agent override attaching all 6 flat tools even on casual text", () => {
    const ext = composeChatControlExtensions({
      sessionId: "s-1",
      agentControl: true,
      sessionControl: undefined,
      autonomicsControl: deps,
    });
    expect(ext.extraTools.map((t) => t.definition.name)).toEqual([...AUTONOMICS_TOOL_NAMES]);
    expect(ext.systemLines).toEqual([AUTONOMICS_SYSTEM_LINE]);
  });

  it("read-only posture attaches zero mutating autonomics tools and suppresses AUTONOMICS_SYSTEM_LINE and cortex-orchestration (F3)", () => {
    const ext = composeChatControlExtensions({
      sessionId: "s-ro",
      agentControl: true,
      posture: "read-only",
      sessionControl: undefined,
      autonomicsControl: deps,
    });
    const names = ext.extraTools.map((t) => t.definition.name);
    expect(ext.extraTools.every((t) => isReadOnlyTool(t.definition))).toBe(true);
    expect(ext.systemLines).not.toContain(AUTONOMICS_SYSTEM_LINE);
    expect(names).toContain("list_autonomics");

    const skills = resolveChatOrchestrationSkills(
      { paths: [] },
      {
        agentControl: true,
        autonomicsOnDemand: true,
        orchestratorHome: true,
        attached: true,
        posture: "read-only",
      },
    );
    expect(skills.paths ?? []).not.toContain(cortexOrchestrationSkillDir());
  });

  it("keeps autonomics tools sticky on follow-up turns without 'autonomic' while keeping new casual chats featherweight", async () => {
    const svc = new ChatSessionService(db);
    svc.attachAutonomicsControl(deps);
    type ChatParamsOf = (s: string, c: Record<string, unknown>, a: string | undefined) => BuildCortexAgentParams;
    const paramsOf = (id: string): BuildCortexAgentParams => {
      const row = getChatSession(db, id)!;
      return (svc as unknown as { buildChatAgentParams: ChatParamsOf }).buildChatAgentParams(
        id,
        row.agentConfig,
        row.stableAgentId,
      );
    };

    try {
      const casualSid = await svc.createSession({
        name: "casual-only",
        agentConfig: {
          provider: "test",
          model: "test-model",
          strategy: "reactive",
          maxIterations: 4,
          enableTools: true,
          testScenario: [{ text: "Just chatting." }],
        },
      });
      for await (const _ of svc.chatStream(casualSid, "What is the capital of France?")) void _;
      const pCasual = paramsOf(casualSid);
      expect(pCasual.extraTools ?? []).toEqual([]);
      expect(pCasual.skills?.paths ?? []).not.toContain(cortexOrchestrationSkillDir());

      // Rebuilding on casual -> orchestration resets the test provider cursor to 0, so
      // index 0 is the toolCall that runs once Turn 2 rebuilds with the 6 flat tools.
      const sid = await svc.createSession({
        name: "prog-disc",
        agentConfig: {
          provider: "test",
          model: "test-model",
          strategy: "reactive",
          maxIterations: 6,
          enableTools: true,
          testScenario: [
            {
              toolCall: {
                name: "create_autonomic",
                args: {
                  id: "natural-bot",
                  name: "Natural Bot",
                  triggerMode: "schedule",
                  schedule: "0 9 * * 1-5",
                },
              },
            },
            { text: "Created natural-bot. Which model and cadence should it use?" },
            { text: "Updated to ollama/qwen3:latest every hour." },
          ],
        },
      });

      // Turn 1: before activation — featherweight (0 autonomics tools, no bundled skill path forced)
      const pBefore = paramsOf(sid);
      expect(pBefore.extraTools ?? []).toEqual([]);
      expect(pBefore.skills?.paths ?? []).not.toContain(cortexOrchestrationSkillDir());

      // Turn 2: natural orchestration intent (no /agent!) — attaches all 6 flat tools & creates autonomic
      for await (const _ of svc.chatStream(sid, "Create a weekday autonomic called natural-bot at 9am")) void _;
      const pDuring = paramsOf(sid);
      expect((pDuring.extraTools ?? []).map((t) => t.definition.name)).toEqual([...AUTONOMICS_TOOL_NAMES]);
      expect(pDuring.skills?.paths ?? []).toContain(cortexOrchestrationSkillDir());
      expect(getGatewayAgent(db, "natural-bot")?.schedule).toBe("0 9 * * 1-5");

      // Turn 3: follow-up reply without the word "autonomic" — tools stay sticky
      for await (const _ of svc.chatStream(sid, "Use ollama/qwen3:latest, every hour")) void _;
      const pAfter = paramsOf(sid);
      expect((pAfter.extraTools ?? []).map((t) => t.definition.name)).toEqual([...AUTONOMICS_TOOL_NAMES]);
      expect(pAfter.skills?.paths ?? []).toContain(cortexOrchestrationSkillDir());
    } finally {
      await svc.disposeAll();
    }
  }, 30_000);

  it("strips ghost cortex-orchestration skill pins from resolveChatOrchestrationSkills and run-started.config under read-only (QA Cycle 3 Item 261)", async () => {
    // 1. Unit pin: resolveChatOrchestrationSkills strips pre-existing cortex-orchestration pins under read-only
    const strippedOnly = resolveChatOrchestrationSkills(
      { paths: [], activate: ["cortex-orchestration"] },
      {
        agentControl: true,
        autonomicsOnDemand: true,
        orchestratorHome: true,
        attached: true,
        posture: "read-only",
      },
    );
    expect(strippedOnly.activate).toBeUndefined();
    expect(strippedOnly.paths).not.toContain(cortexOrchestrationSkillDir());

    const keptOther = resolveChatOrchestrationSkills(
      { paths: [], activate: ["Cortex-Orchestration", "custom-readonly-skill"] },
      {
        agentControl: false,
        autonomicsOnDemand: true,
        orchestratorHome: false,
        attached: true,
        posture: "read-only",
      },
    );
    expect(keptOther.activate).toEqual(["custom-readonly-skill"]);

    // 2. End-to-end pin: ChatSessionService.chatStream under read-only never records cortex-orchestration in run-started.config.skills.pinned
    const svc = new ChatSessionService(db);
    svc.attachAutonomicsControl(deps);
    try {
      const sid = await svc.createSession({
        name: "ro-no-ghost-pin",
        agentConfig: {
          provider: "test",
          model: "test-model",
          strategy: "reactive",
          maxIterations: 4,
          toolPosture: "read-only",
          traceRuns: false,
          skills: { paths: [], activate: ["cortex-orchestration"] },
          testScenario: [{ text: "Read-only reply without orchestration pin." }],
        },
      });
      for await (const _ of svc.chatStream(
        sid,
        "List my autonomics and explain how they are configured",
        undefined,
        undefined,
        { skills: ["cortex-orchestration"] },
      )) {
        void _;
      }
      const turns = getChatTurns(db, sid);
      const assistantTurn = [...turns].reverse().find((t) => t.role === "assistant");
      expect(assistantTurn).toBeDefined();
      const pinned = assistantTurn?.trace?.skills?.pinned ?? [];
      expect(pinned).not.toContain("cortex-orchestration");
    } finally {
      await svc.disposeAll();
    }
  }, 30_000);
});

// Run: bun run repo test apps/cortex/server/tests/bot-worker-runtime-bridge.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { getChatTurns } from "../db/chat-queries.js";
import { getGatewayAgent, upsertRun } from "../db/queries.js";
import { createAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { updateBotTeam } from "../services/fleet-team.js";
import { buildBotHomeChatConfig } from "../services/bot-home-chat.js";
import { listBotWorkers } from "../services/bot-workers.js";
import {
  syncChatSubAgentStreamEvent,
  syncRuntimeSubAgentIngestEvent,
} from "../services/bot-worker-runtime-bridge.js";
import { buildBotDelegationSystemLines } from "../services/bot-delegation-prompt.js";
import { composeChatControlExtensions } from "../services/autonomics-chat-tools.js";
import { McpLazyTurnState } from "../services/mcp-lazy-loader.js";
import { gatewayConfigToBuildParams } from "../services/gateway-process-manager.js";
import { resolveToolPostureBundle } from "../services/tool-posture.js";
import {
  installResourceEventEmitter,
  type CortexResourceName,
} from "../services/resource-events.js";

function noopGateway(): AutonomicsGateway {
  return {
    listProcesses: () => [],
    startProcess: () => {},
    stopProcess: () => {},
    agentRemoved: () => {},
    triggerNow: async (agentId) => ({ runId: `run-${agentId}`, agentId }),
  };
}

describe("Runtime subagent -> cortex_bot_workers bridge", () => {
  let db: Database;
  let emitted: Array<{ resource: CortexResourceName; action?: string | undefined; id?: string | undefined }>;

  beforeEach(async () => {
    db = new Database(":memory:");
    applySchema(db);
    emitted = [];
    installResourceEventEmitter((resource, action, id) => {
      emitted.push({ resource, action, id });
    });

    const created = await createAutonomic(db, noopGateway(), {
      id: "crypto-bot",
      name: "Crypto Bot",
      provider: "ollama",
      model: "mimo-v2.6:latest",
      dynamicSubAgents: true,
    });
    expect(created.ok).toBe(true);
    const roleRes = updateBotTeam(db, "crypto-bot", { role: "orchestrator" });
    expect(roleRes.ok).toBe(true);
  });

  afterEach(() => {
    installResourceEventEmitter(null);
    db.close();
  });

  it("bridges SubAgentSpawned -> SubAgentCompleted into cortex_bot_workers with seeded drill-in session and bot-workers resource events", () => {
    syncRuntimeSubAgentIngestEvent(db, "crypto-bot", "run-parent-1", {
      _tag: "SubAgentSpawned",
      parentBotId: "crypto-bot",
      parentRunId: "run-parent-1",
      subAgentId: "sub-btc-1",
      name: "crypto-research-btc",
      task: "Analyze BTC 24h price action and volume.",
      provider: "ollama",
      model: "mimo-v2.6:latest",
    });

    const afterSpawn = listBotWorkers(db, "crypto-bot");
    expect(afterSpawn.ok).toBe(true);
    if (!afterSpawn.ok) return;
    expect(afterSpawn.workers).toHaveLength(1);
    const worker = afterSpawn.workers[0]!;
    expect(worker.name).toBe("crypto-research-btc");
    expect(worker.status).toBe("running");
    expect(worker.subAgentId).toBe("sub-btc-1");
    expect(worker.parentRunId).toBe("run-parent-1");
    expect(worker.sessionId).toBeTruthy();

    // Emitted cortex.resource.changed (bot-workers) immediately on spawn
    expect(
      emitted.some((e) => e.resource === "bot-workers" && e.action === "spawn" && e.id === "crypto-bot"),
    ).toBe(true);

    // Drill-in session seeded with task prompt
    const turnsOnSpawn = getChatTurns(db, worker.sessionId);
    expect(turnsOnSpawn).toHaveLength(1);
    expect(turnsOnSpawn[0]!.role).toBe("user");
    expect(turnsOnSpawn[0]!.content).toContain("Analyze BTC 24h price action");

    // Repeated SubAgentSpawned deduplicates cleanly
    syncRuntimeSubAgentIngestEvent(db, "crypto-bot", "run-parent-1", {
      _tag: "SubAgentSpawned",
      parentBotId: "crypto-bot",
      parentRunId: "run-parent-1",
      subAgentId: "sub-btc-1",
      name: "crypto-research-btc",
      task: "Analyze BTC 24h price action and volume.",
    });
    const afterDup = listBotWorkers(db, "crypto-bot");
    expect(afterDup.ok && afterDup.workers.length).toBe(1);

    // Completion updates worker status, seeds assistant response, and emits bot-workers complete
    syncRuntimeSubAgentIngestEvent(db, "crypto-bot", "run-parent-1", {
      _tag: "SubAgentCompleted",
      parentBotId: "crypto-bot",
      parentRunId: "run-parent-1",
      subAgentId: "sub-btc-1",
      output: "BTC is trading at $96,400 (+2.4% 24h) with strong spot volume.",
      costUsd: 0.002,
      tokensUsed: 320,
      toolsUsed: ["web-search"],
    });

    const afterDone = listBotWorkers(db, "crypto-bot");
    expect(afterDone.ok).toBe(true);
    if (!afterDone.ok) return;
    expect(afterDone.workers).toHaveLength(1);
    expect(afterDone.workers[0]!.status).toBe("completed");
    expect(afterDone.workers[0]!.costUsd).toBeCloseTo(0.002, 6);

    const turnsOnDone = getChatTurns(db, worker.sessionId);
    expect(turnsOnDone).toHaveLength(2);
    expect(turnsOnDone[1]!.role).toBe("assistant");
    expect(turnsOnDone[1]!.content).toContain("$96,400");
    expect(turnsOnDone[1]!.toolsUsed).toContain("web-search");

    expect(
      emitted.some((e) => e.resource === "bot-workers" && e.action === "complete" && e.id === "crypto-bot"),
    ).toBe(true);
  });

  it("bridges EventBus AgentStarted/ToolCallCompleted/AgentCompleted and Home Chat SubAgentActivity without duplicates", () => {
    upsertRun(db, "crypto-bot", "root-run-42", "Crypto Bot");

    // 1. Parent calls spawn-agent with task
    syncRuntimeSubAgentIngestEvent(db, "crypto-bot", "root-run-42", {
      _tag: "ToolCallStarted",
      toolName: "spawn-agent",
      args: { name: "crypto-research-eth", task: "Summarize ETH staking yield." },
    });

    // 2. Child emits AgentStarted with parentRunId
    syncRuntimeSubAgentIngestEvent(db, "crypto-research-eth-a1b2c3", "child-eth-1", {
      _tag: "AgentStarted",
      parentRunId: "root-run-42",
      agentDisplayName: "crypto-research-eth-a1b2c3",
      provider: "ollama",
      model: "mimo-v2.6:latest",
    });

    // 3. Child runs a tool
    syncRuntimeSubAgentIngestEvent(db, "crypto-research-eth-a1b2c3", "child-eth-1", {
      _tag: "ToolCallCompleted",
      callId: "tc-1",
      toolName: "web-search",
      success: true,
      result: "ETH staking APR is 3.4%",
    });

    // 4. Bus AgentCompleted fires without full output, then Home Chat SubAgentActivity StreamCompleted delivers full output
    syncRuntimeSubAgentIngestEvent(db, "crypto-research-eth-a1b2c3", "child-eth-1", {
      _tag: "AgentCompleted",
      success: true,
      totalTokens: 210,
    });

    const row = getGatewayAgent(db, "crypto-bot")!;
    const homeCfg = buildBotHomeChatConfig(row);
    // SubAgentActivity carries `run.key` (child taskId) and hierarchical `run.runId`; must deduplicate on `run.key`.
    syncChatSubAgentStreamEvent(db, homeCfg, {
      _tag: "SubAgentActivity",
      run: { key: "child-eth-1", runId: "root-run-42.crypto-research-eth-ce19f57c", parentRunId: "root-run-42", depth: 1, name: "crypto-research-eth" },
      event: {
        _tag: "StreamCompleted",
        output: "ETH staking yield currently averages 3.4% APR across validators.",
        success: true,
        metadata: { tokensUsed: 210, cost: 0.001 },
      },
    });

    const workers = listBotWorkers(db, "crypto-bot");
    expect(workers.ok).toBe(true);
    if (!workers.ok) return;
    expect(workers.workers).toHaveLength(1);
    const ethWorker = workers.workers[0]!;
    expect(ethWorker.name).toBe("crypto-research-eth");
    expect(ethWorker.status).toBe("completed");

    const turns = getChatTurns(db, ethWorker.sessionId);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.content).toBe("Summarize ETH staking yield.");
    expect(turns[1]!.content).toContain("3.4% APR");
    expect(turns[1]!.toolsUsed).toContain("web-search");
  });
});

describe("Proactive Orchestrator & dynamicSubAgents delegation prompt + tool surface", () => {
  let db: Database;

  beforeEach(async () => {
    db = new Database(":memory:");
    applySchema(db);
    await createAutonomic(db, noopGateway(), {
      id: "lead-orch",
      name: "Lead Orchestrator",
      provider: "ollama",
      model: "mimo-v2.6:latest",
      toolPosture: "auto",
    });
    updateBotTeam(db, "lead-orch", { role: "orchestrator" });
  });

  afterEach(() => {
    db.close();
  });

  it("includes proactive Coordinator guidance and immediately surfaces worker tools for Orchestrator bots without explicit user keywords", () => {
    const row = getGatewayAgent(db, "lead-orch")!;
    const homeCfg = buildBotHomeChatConfig(row);
    expect(homeCfg.botRole).toBe("orchestrator");
    expect(resolveToolPostureBundle({ ...homeCfg, toolPosture: "auto" }, db).disclosure).toBe("all");

    const ext = composeChatControlExtensions({
      sessionId: "sess-1",
      agentControl: false,
      autonomicsOnDemand: false,
      sessionControl: undefined,
      autonomicsControl: { db, gateway: noopGateway() },
      lazyMcp: {
        db,
        state: new McpLazyTurnState(),
        agentConfig: homeCfg,
      },
    });

    const toolNames = ext.extraTools.map((t) => t.definition.name);
    expect(toolNames).toContain("spawn_worker");
    expect(toolNames).toContain("list_workers");
    expect(toolNames).toContain("message_worker");
    expect(toolNames).toContain("stop_worker");

    const combinedPrompt = ext.systemLines.join("\n");
    expect(combinedPrompt).toContain("Orchestrator Operating Rule");
    expect(combinedPrompt).toContain("spawn-agent");
    expect(combinedPrompt).toContain("spawn_worker");
    expect(combinedPrompt).toContain("lead-orch");

    // Gateway autonomous run path also receives proactive delegation prompt
    const rawConfig = JSON.parse(row.config) as Record<string, unknown>;
    const gwParams = gatewayConfigToBuildParams({
      agentId: row.agent_id,
      name: row.name,
      config: rawConfig,
      mcpConfigs: [],
    });
    expect(gwParams.systemPrompt).toContain("Orchestrator Operating Rule");
  });

  it("adds concise parallel-delegation hint for specialist bots with dynamicSubAgents and omits it otherwise", () => {
    const specialistDynamic = buildBotDelegationSystemLines({
      role: "specialist",
      dynamicSubAgents: true,
      botId: "researcher",
    });
    expect(specialistDynamic).toHaveLength(1);
    expect(specialistDynamic[0]).toContain("Subagent Delegation");
    expect(specialistDynamic[0]).toContain("spawn-agent");

    const plainSpecialist = buildBotDelegationSystemLines({
      role: "specialist",
      dynamicSubAgents: false,
      botId: "plain-bot",
    });
    expect(plainSpecialist).toHaveLength(0);
  });

  it("disambiguates *_worker aliases from spawn-agent/manage-agents when dynamicSubAgents is active and preserves standalone wording otherwise", () => {
    const row = getGatewayAgent(db, "lead-orch")!;
    const dualCfg = { ...buildBotHomeChatConfig(row), dynamicSubAgents: true };
    const dualExt = composeChatControlExtensions({
      sessionId: "sess-dual",
      agentControl: false,
      autonomicsOnDemand: false,
      sessionControl: undefined,
      autonomicsControl: { db, gateway: noopGateway() },
      lazyMcp: {
        db,
        state: new McpLazyTurnState(),
        agentConfig: dualCfg,
      },
    });
    const dualListWorkers = dualExt.extraTools.find((t) => t.definition.name === "list_workers")!;
    const dualSpawnWorker = dualExt.extraTools.find((t) => t.definition.name === "spawn_worker")!;
    expect(dualListWorkers.definition.description).toContain("manage-agents");
    expect(dualListWorkers.definition.description.toLowerCase()).toContain("persistent");
    expect(dualSpawnWorker.definition.description).toContain("spawn-agent");
    expect(dualExt.systemLines.join("\n")).toContain("manage-agents");

    const legacyCfg = { ...buildBotHomeChatConfig(row), dynamicSubAgents: false };
    const legacyExt = composeChatControlExtensions({
      sessionId: "sess-legacy",
      agentControl: false,
      autonomicsOnDemand: false,
      sessionControl: undefined,
      autonomicsControl: { db, gateway: noopGateway() },
      lazyMcp: {
        db,
        state: new McpLazyTurnState(),
        agentConfig: legacyCfg,
      },
    });
    const legacyListWorkers = legacyExt.extraTools.find((t) => t.definition.name === "list_workers")!;
    expect(legacyListWorkers.definition.description).not.toContain("manage-agents");
  });
});

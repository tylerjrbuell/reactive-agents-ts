import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { getChatTurns } from "../db/chat-queries.js";
import { upsertRun } from "../db/queries.js";
import { createAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { updateBotTeam } from "../services/fleet-team.js";
import { listBotWorkers } from "../services/bot-workers.js";
import {
  resetRetainedWorkerSnapshots,
  syncChatSubAgentStreamEvent,
  syncRuntimeSubAgentIngestEvent,
} from "../services/bot-worker-runtime-bridge.js";
import { resetLiveWorkerStreams } from "../services/bot-worker-live-stream.js";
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

describe("In-place subagent continuation in bot-worker-runtime-bridge", () => {
  let db: Database;
  let emitted: Array<{ resource: CortexResourceName; action?: string | undefined; id?: string | undefined }>;

  beforeEach(async () => {
    db = new Database(":memory:");
    applySchema(db);
    resetLiveWorkerStreams();
    resetRetainedWorkerSnapshots();
    emitted = [];
    installResourceEventEmitter((resource, action, id) => {
      emitted.push({ resource, action, id });
    });

    const created = await createAutonomic(db, noopGateway(), {
      id: "lead-bot",
      name: "Lead Bot",
      provider: "ollama",
      model: "mimo-v2.6:latest",
      dynamicSubAgents: true,
    });
    expect(created.ok).toBe(true);
    updateBotTeam(db, "lead-bot", { role: "orchestrator" });
  });

  afterEach(() => {
    installResourceEventEmitter(null);
    resetLiveWorkerStreams();
    resetRetainedWorkerSnapshots();
    db.close();
  });

  it("updates the single existing worker row in place when the same subAgentId is continued (failed -> running -> completed) with cumulative tokens and attempt history", () => {
    // Attempt 1: spawn -> fail
    syncRuntimeSubAgentIngestEvent(db, "lead-bot", "run-parent-1", {
      _tag: "SubAgentSpawned",
      parentBotId: "lead-bot",
      parentRunId: "run-parent-1",
      subAgentId: "sub-researcher-1",
      name: "researcher",
      task: "Find BTC price",
    });

    syncRuntimeSubAgentIngestEvent(db, "lead-bot", "run-parent-1", {
      _tag: "SubAgentFailed",
      parentBotId: "lead-bot",
      parentRunId: "run-parent-1",
      subAgentId: "sub-researcher-1",
      error: "Rate limited on first attempt",
      tokensUsed: 150,
      costUsd: 0.001,
    });

    const afterFail = listBotWorkers(db, "lead-bot");
    expect(afterFail.ok).toBe(true);
    if (!afterFail.ok) return;
    expect(afterFail.workers).toHaveLength(1);
    const workerAfterFail = afterFail.workers[0]!;
    expect(workerAfterFail.status).toBe("failed");
    expect(workerAfterFail.tokensUsed).toBe(150);

    // Attempt 2: continue with same subAgentId -> status returns to running, tokens NOT reset to 0
    syncRuntimeSubAgentIngestEvent(db, "lead-bot", "run-parent-1", {
      _tag: "SubAgentSpawned",
      parentBotId: "lead-bot",
      parentRunId: "run-parent-1",
      subAgentId: "sub-researcher-1",
      continuedFrom: "sub-researcher-1",
      name: "researcher",
      task: "Retry BTC price using fallback source",
    });

    const whileContinuing = listBotWorkers(db, "lead-bot");
    expect(whileContinuing.ok).toBe(true);
    if (!whileContinuing.ok) return;
    expect(whileContinuing.workers).toHaveLength(1);
    expect(whileContinuing.workers[0]!.id).toBe(workerAfterFail.id);
    expect(whileContinuing.workers[0]!.status).toBe("running");
    expect(whileContinuing.workers[0]!.tokensUsed).toBe(150);
    expect(whileContinuing.workers[0]!.attempts).toBe(2);

    // Attempt 2 completes with additional tokens and output
    syncRuntimeSubAgentIngestEvent(db, "lead-bot", "run-parent-1", {
      _tag: "SubAgentCompleted",
      parentBotId: "lead-bot",
      parentRunId: "run-parent-1",
      subAgentId: "sub-researcher-1",
      output: "BTC is $98,200 across spot exchanges.",
      tokensUsed: 250,
      costUsd: 0.002,
      toolsUsed: ["web-search"],
    });

    const afterContinue = listBotWorkers(db, "lead-bot");
    expect(afterContinue.ok).toBe(true);
    if (!afterContinue.ok) return;
    expect(afterContinue.workers).toHaveLength(1);
    const finalWorker = afterContinue.workers[0]!;
    expect(finalWorker.id).toBe(workerAfterFail.id);
    expect(finalWorker.status).toBe("completed");
    expect(finalWorker.tokensUsed).toBe(400);
    expect(finalWorker.costUsd).toBeCloseTo(0.003, 6);
    expect(finalWorker.attempts).toBe(2);

    // Attempt history preserved in the worker's single drill-in session (4 turns: 2 attempts)
    const turns = getChatTurns(db, finalWorker.sessionId);
    expect(turns).toHaveLength(4);
    expect(turns[0]!.role).toBe("user");
    expect(turns[0]!.content).toContain("Find BTC price");
    expect(turns[1]!.role).toBe("assistant");
    expect(turns[1]!.content).toContain("Rate limited");
    expect(turns[2]!.role).toBe("user");
    expect(turns[2]!.content).toContain("Retry BTC price");
    expect(turns[3]!.role).toBe("assistant");
    expect(turns[3]!.content).toContain("$98,200");
  });

  it("defensively collapses a continuedFrom lineage event with a new child runId into the single existing worker row", () => {
    upsertRun(db, "lead-bot", "root-run-9", "Lead Bot");

    // Attempt 1 via AgentStarted / AgentCompleted
    syncRuntimeSubAgentIngestEvent(db, "researcher-1", "sub-orig-1", {
      _tag: "AgentStarted",
      parentRunId: "root-run-9",
      agentDisplayName: "researcher",
      task: "Draft summary",
    });
    syncRuntimeSubAgentIngestEvent(db, "researcher-1", "sub-orig-1", {
      _tag: "AgentCompleted",
      success: true,
      output: "Draft v1",
      totalTokens: 100,
    });

    const afterFirst = listBotWorkers(db, "lead-bot");
    expect(afterFirst.ok && afterFirst.workers.length).toBe(1);
    const origId = afterFirst.ok ? afterFirst.workers[0]!.id : "";

    // Attempt 2 arrives with a distinct attempt runId (`sub-attempt-2`) and `continuedFrom: "sub-orig-1"`
    syncRuntimeSubAgentIngestEvent(db, "researcher-2", "sub-attempt-2", {
      _tag: "AgentStarted",
      parentRunId: "root-run-9",
      continuedFrom: "sub-orig-1",
      agentDisplayName: "researcher",
      task: "Expand section 2",
    });

    const duringSecond = listBotWorkers(db, "lead-bot");
    expect(duringSecond.ok).toBe(true);
    if (!duringSecond.ok) return;
    expect(duringSecond.workers).toHaveLength(1);
    expect(duringSecond.workers[0]!.id).toBe(origId);
    expect(duringSecond.workers[0]!.status).toBe("running");

    syncRuntimeSubAgentIngestEvent(db, "researcher-2", "sub-attempt-2", {
      _tag: "AgentCompleted",
      continuedFrom: "sub-orig-1",
      success: true,
      output: "Draft v2 with expanded section 2",
      totalTokens: 180,
    });

    const afterSecond = listBotWorkers(db, "lead-bot");
    expect(afterSecond.ok).toBe(true);
    if (!afterSecond.ok) return;
    expect(afterSecond.workers).toHaveLength(1);
    expect(afterSecond.workers[0]!.id).toBe(origId);
    expect(afterSecond.workers[0]!.status).toBe("completed");
    expect(afterSecond.workers[0]!.tokensUsed).toBe(280);
    expect(afterSecond.workers[0]!.attempts).toBe(2);
  });

  it("handles multi-hop continuation (run-1 -> run-2 -> run-3) via canonical persisted worker state without an alias registry", () => {
    upsertRun(db, "lead-bot", "root-run-multi", "Lead Bot");

    // Attempt 1
    syncRuntimeSubAgentIngestEvent(db, "researcher-1", "run-1", {
      _tag: "AgentStarted",
      parentRunId: "root-run-multi",
      agentDisplayName: "researcher",
      task: "Step 1",
    });
    syncRuntimeSubAgentIngestEvent(db, "researcher-1", "run-1", {
      _tag: "AgentCompleted",
      success: true,
      output: "Result 1",
      totalTokens: 100,
    });

    const w1 = listBotWorkers(db, "lead-bot");
    expect(w1.ok && w1.workers.length).toBe(1);
    const workerId = w1.ok ? w1.workers[0]!.id : "";
    const sessionId = w1.ok ? w1.workers[0]!.sessionId : "";

    // Attempt 2: new subAgentId run-2, continuedFrom run-1, followed by events carrying only run-2
    syncRuntimeSubAgentIngestEvent(db, "researcher-2", "run-2", {
      _tag: "AgentStarted",
      parentRunId: "root-run-multi",
      continuedFrom: "run-1",
      agentDisplayName: "researcher",
      task: "Step 2",
    });
    syncRuntimeSubAgentIngestEvent(db, "researcher-2", "run-2", {
      _tag: "ToolCallCompleted",
      callId: "tc-run-2",
      toolName: "web-search",
      success: true,
      result: "Found data",
    });
    syncRuntimeSubAgentIngestEvent(db, "researcher-2", "run-2", {
      _tag: "AgentCompleted",
      success: true,
      output: "Result 2",
      totalTokens: 120,
    });

    // Attempt 3: new subAgentId run-3, continuedFrom run-2
    syncRuntimeSubAgentIngestEvent(db, "researcher-3", "run-3", {
      _tag: "AgentStarted",
      parentRunId: "root-run-multi",
      continuedFrom: "run-2",
      agentDisplayName: "researcher",
      task: "Step 3",
    });
    syncRuntimeSubAgentIngestEvent(db, "researcher-3", "run-3", {
      _tag: "AgentCompleted",
      success: true,
      output: "Result 3",
      totalTokens: 150,
    });

    const finalList = listBotWorkers(db, "lead-bot");
    expect(finalList.ok).toBe(true);
    if (!finalList.ok) return;
    expect(finalList.workers).toHaveLength(1);
    const finalWorker = finalList.workers[0]!;
    expect(finalWorker.id).toBe(workerId);
    expect(finalWorker.sessionId).toBe(sessionId);
    expect(finalWorker.subAgentId).toBe("run-3");
    expect(finalWorker.status).toBe("completed");
    expect(finalWorker.attempts).toBe(3);
    expect(finalWorker.tokensUsed).toBe(370);

    const turns = getChatTurns(db, sessionId);
    expect(turns).toHaveLength(6);
    expect(turns[3]!.toolsUsed).toContain("web-search");
    expect(turns[5]!.content).toContain("Result 3");
  });

  it("updates docs-explorer in place when manage-agents continue launches a new child runId (2 workers, not 3) and settles cortex_runs", () => {
    const parentRunId = "01MBA5J9CCYS0TRKS6P2CJAEMC";
    const continuedRunId = "01MBA5X7W7H1GZFMAHPA3MYR2K";
    upsertRun(db, "lead-bot", parentRunId, "Lead Bot");
    upsertRun(db, "docs-explorer", "01MBA5J9FIRST", "docs-explorer");
    upsertRun(db, "docs-explorer", continuedRunId, "docs-explorer");

    const sessionCfg = { isBotHomeChat: true, botId: "lead-bot" };

    // Attempt 1: docs-explorer + airbnb-kalamazoo
    syncChatSubAgentStreamEvent(db, sessionCfg, {
      _tag: "SubAgentActivity",
      run: {
        key: "01MBA5J9FIRST",
        runId: `${parentRunId}.docs-explorer-37b48160`,
        parentRunId,
        depth: 1,
        name: "docs-explorer",
      },
      event: { _tag: "PhaseStarted", phase: "sub-agent", timestamp: 1000 },
    });
    syncChatSubAgentStreamEvent(db, sessionCfg, {
      _tag: "SubAgentActivity",
      run: {
        key: "01MBA5J9FIRST",
        runId: `${parentRunId}.docs-explorer-37b48160`,
        parentRunId,
        depth: 1,
        name: "docs-explorer",
      },
      event: {
        _tag: "StreamCompleted",
        output: "Docs pass 1",
        success: true,
        metadata: { tokensUsed: 300, cost: 0.001 },
      },
    });
    syncChatSubAgentStreamEvent(db, sessionCfg, {
      _tag: "SubAgentActivity",
      run: {
        key: "01MBA5J9AIRBNB",
        runId: `${parentRunId}.airbnb-kalamazoo-11223344`,
        parentRunId,
        depth: 1,
        name: "airbnb-kalamazoo",
      },
      event: {
        _tag: "StreamCompleted",
        output: "Airbnb done",
        success: true,
        metadata: { tokensUsed: 450, cost: 0.002 },
      },
    });

    // Continue docs-explorer via manage-agents with a NEW child runId
    syncChatSubAgentStreamEvent(db, sessionCfg, {
      _tag: "ToolCallStarted",
      toolName: "manage-agents",
      args: {
        action: "continue",
        id: `${parentRunId}.docs-explorer-37b48160`,
        message: "Check API section too",
      },
    });
    syncChatSubAgentStreamEvent(db, sessionCfg, {
      _tag: "SubAgentActivity",
      run: {
        key: continuedRunId,
        runId: continuedRunId,
        parentRunId,
        depth: 1,
        name: "docs-explorer",
      },
      event: { _tag: "PhaseStarted", phase: "sub-agent", timestamp: 3000 },
    });
    syncChatSubAgentStreamEvent(db, sessionCfg, {
      _tag: "SubAgentActivity",
      run: {
        key: continuedRunId,
        runId: continuedRunId,
        parentRunId,
        depth: 1,
        name: "docs-explorer",
      },
      event: {
        _tag: "StreamCompleted",
        output: "Docs pass 2",
        success: true,
        metadata: { tokensUsed: 250, cost: 0.001 },
      },
    });

    const workersRes = listBotWorkers(db, "lead-bot");
    expect(workersRes.ok).toBe(true);
    if (!workersRes.ok) return;
    expect(workersRes.workers).toHaveLength(2);
    const docs = workersRes.workers.find((w) => w.name === "docs-explorer");
    expect(docs).toBeDefined();
    expect(docs!.status).toBe("completed");
    expect(docs!.attempts).toBe(2);
    expect(docs!.tokensUsed).toBe(550);

    // Settled child run must not remain 'live' in cortex_runs (prevents stale '1 agent running' header)
    const runRow = db
      .prepare("SELECT status FROM cortex_runs WHERE run_id = ?")
      .get(continuedRunId) as { status: string } | null;
    expect(runRow?.status).toBe("completed");
  });
});

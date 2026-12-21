// Run: bun run repo test apps/cortex/server/tests/bot-worker-live-stream.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { openDatabase } from "../db/schema.js";
import { getChatTurns } from "../db/chat-queries.js";
import { getGatewayAgent } from "../db/queries.js";
import { rmDbFiles, tmpDbPath } from "./helpers/tmp-db.js";
import { createAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { updateBotTeam } from "../services/fleet-team.js";
import { listBotWorkers } from "../services/bot-workers.js";
import { buildBotHomeChatConfig } from "../services/bot-home-chat.js";
import {
  syncChatSubAgentStreamEvent,
  syncRuntimeSubAgentIngestEvent,
} from "../services/bot-worker-runtime-bridge.js";
import {
  getLiveWorkerSessionId,
  installBotWorkerDetachedTurns,
  installBotWorkerStreamBroadcaster,
  resetLiveWorkerStreams,
} from "../services/bot-worker-live-stream.js";
import { DetachedTurns, type ChatStreamEvent } from "../services/chat-detached-turn.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { chatRouter } from "../api/chat.js";
import { installResourceEventEmitter } from "../services/resource-events.js";

function noopGateway(): AutonomicsGateway {
  return {
    listProcesses: () => [],
    startProcess: () => {},
    stopProcess: () => {},
    agentRemoved: () => {},
    triggerNow: async (agentId) => ({ runId: `run-${agentId}`, agentId }),
  };
}

const dbPath = tmpDbPath("bot-worker-live-stream");

describe("Live subagent worker streaming & mid-run rehydration", () => {
  let db: ReturnType<typeof openDatabase>;
  let svc: ChatSessionService;
  let detachedTurns: DetachedTurns;
  let app: { handle: (r: Request) => Promise<Response> };
  let broadcastFrames: Array<{ sessionId: string; subAgentId: string; event: ChatStreamEvent }>;

  beforeEach(async () => {
    db = openDatabase(dbPath);
    svc = new ChatSessionService(db);
    detachedTurns = new DetachedTurns();
    broadcastFrames = [];

    installResourceEventEmitter(null);
    installBotWorkerDetachedTurns(detachedTurns);
    installBotWorkerStreamBroadcaster((sessionId, subAgentId, event) => {
      broadcastFrames.push({ sessionId, subAgentId, event });
    });

    app = new Elysia().use(chatRouter(svc, undefined, undefined, undefined, undefined, detachedTurns));

    const created = await createAutonomic(db, noopGateway(), {
      id: "orchestrator-bot",
      name: "Orchestrator Bot",
      provider: "ollama",
      model: "mimo-v2.6:latest",
      dynamicSubAgents: true,
    });
    expect(created.ok).toBe(true);
    updateBotTeam(db, "orchestrator-bot", { role: "orchestrator" });
  });

  afterEach(() => {
    resetLiveWorkerStreams();
    installBotWorkerDetachedTurns(null);
    installBotWorkerStreamBroadcaster(null);
    installResourceEventEmitter(null);
    db.close();
    rmDbFiles(dbPath);
  });

  it("projects live subagent tool calls, reasoning steps, and tokens BEFORE SubAgentCompleted, serves liveSnapshot on GET /sessions/:id, streams SSE, and persists rich trace", async () => {
    // 1. Spawn subagent worker
    syncRuntimeSubAgentIngestEvent(db, "orchestrator-bot", "run-root-1", {
      _tag: "SubAgentSpawned",
      parentBotId: "orchestrator-bot",
      parentRunId: "run-root-1",
      subAgentId: "sub-live-1",
      name: "research-btc",
      task: "Analyze BTC 24h volume and market catalysts.",
      provider: "ollama",
      model: "mimo-v2.6:latest",
    });

    const workers = listBotWorkers(db, "orchestrator-bot");
    expect(workers.ok).toBe(true);
    if (!workers.ok) return;
    const worker = workers.workers[0]!;
    expect(getLiveWorkerSessionId("sub-live-1")).toBe(worker.sessionId);

    // 2. Emit live events while subagent is still running (before SubAgentCompleted)
    syncRuntimeSubAgentIngestEvent(db, "research-btc", "sub-live-1", {
      _tag: "ReasoningStepCompleted",
      step: 1,
      maxIterations: 4,
      thought: "Fetching current BTC volume via web-search.",
    });
    syncRuntimeSubAgentIngestEvent(db, "research-btc", "sub-live-1", {
      _tag: "ToolCallStarted",
      toolName: "web-search",
      callId: "call-1",
      args: { query: "BTC 24h volume" },
    });
    syncRuntimeSubAgentIngestEvent(db, "research-btc", "sub-live-1", {
      _tag: "ToolCallCompleted",
      toolName: "web-search",
      callId: "call-1",
      success: true,
      iteration: 1,
      args: { query: "BTC 24h volume" },
      result: "BTC spot volume is $42.5B (+14%).",
      durationMs: 120,
    });
    syncRuntimeSubAgentIngestEvent(db, "research-btc", "sub-live-1", {
      _tag: "TextDelta",
      text: "BTC spot volume ",
    });
    syncRuntimeSubAgentIngestEvent(db, "research-btc", "sub-live-1", {
      _tag: "TextDelta",
      text: "reached $42.5B.",
    });
    syncRuntimeSubAgentIngestEvent(db, "research-btc", "sub-live-1", {
      _tag: "LLMRequestCompleted",
      tokensUsed: 240,
      inputTokens: 180,
      outputTokens: 60,
    });

    // WS broadcaster received live chat-stream frames for worker.sessionId BEFORE completion
    const workerFrames = broadcastFrames.filter((f) => f.sessionId === worker.sessionId);
    expect(workerFrames.map((f) => f.event._tag)).toEqual([
      "ThoughtEmitted",
      "IterationProgress",
      "ToolCallStarted",
      "ToolCallCompleted",
      "TextDelta",
      "TextDelta",
      "TokenUsage",
    ]);

    // GET /api/chat/sessions/:workerSessionId returns persisted user prompt + live activeTurn snapshot!
    const sessionRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(worker.sessionId)}`),
    );
    expect(sessionRes.status).toBe(200);
    const sessionBody = (await sessionRes.json()) as {
      turns: Array<{ role: string; content: string }>;
      activeTurn?: {
        active: boolean;
        message: string;
        userTurnPersisted?: boolean;
        liveSnapshot?: {
          content: string;
          tokensUsed: number;
          toolCalls: Array<{ id: string; name: string; status: string }>;
          reasoningSteps: Array<{ iteration: number; thought: string }>;
        };
      };
    };
    expect(sessionBody.turns).toHaveLength(1);
    expect(sessionBody.turns[0]!.role).toBe("user");
    expect(sessionBody.activeTurn?.active).toBe(true);
    expect(sessionBody.activeTurn?.userTurnPersisted).toBe(true);
    expect(sessionBody.activeTurn?.liveSnapshot?.content).toBe("BTC spot volume reached $42.5B.");
    expect(sessionBody.activeTurn?.liveSnapshot?.tokensUsed).toBe(240);
    expect(sessionBody.activeTurn?.liveSnapshot?.toolCalls).toHaveLength(1);
    expect(sessionBody.activeTurn?.liveSnapshot?.toolCalls[0]).toMatchObject({
      id: "call-1",
      name: "web-search",
      status: "done",
    });
    expect(sessionBody.activeTurn?.liveSnapshot?.reasoningSteps).toHaveLength(1);
    expect(sessionBody.activeTurn?.liveSnapshot?.reasoningSteps[0]?.thought).toContain("Fetching current BTC volume");

    // GET /api/chat/sessions/:workerSessionId/chat/active also exposes the live snapshot
    const activeRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(worker.sessionId)}/chat/active`),
    );
    const activeBody = (await activeRes.json()) as {
      active: boolean;
      userTurnPersisted?: boolean;
      liveSnapshot?: { content: string };
    };
    expect(activeBody.active).toBe(true);
    expect(activeBody.userTurnPersisted).toBe(true);
    expect(activeBody.liveSnapshot?.content).toBe("BTC spot volume reached $42.5B.");

    // 3. Attach to live SSE stream mid-run, then emit more tokens + SubAgentCompleted
    const ssePromise = app
      .handle(new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(worker.sessionId)}/chat/stream/active`))
      .then((r) => r.text());

    syncRuntimeSubAgentIngestEvent(db, "research-btc", "sub-live-1", {
      _tag: "TextDelta",
      text: " Strong institutional inflows.",
    });
    syncRuntimeSubAgentIngestEvent(db, "orchestrator-bot", "run-root-1", {
      _tag: "SubAgentCompleted",
      parentBotId: "orchestrator-bot",
      parentRunId: "run-root-1",
      subAgentId: "sub-live-1",
      output: "BTC spot volume reached $42.5B. Strong institutional inflows.",
      tokensUsed: 300,
      toolsUsed: ["web-search"],
    });

    const sseText = await ssePromise;
    expect(sseText).toContain('"_tag":"ToolCallStarted"');
    expect(sseText).toContain('"_tag":"ToolCallCompleted"');
    expect(sseText).toContain('"_tag":"TextDelta"');
    expect(sseText).toContain("Strong institutional inflows.");
    expect(sseText).toContain('"_tag":"StreamCompleted"');

    // 4. After completion, activeTurn is closed and persisted assistant turn keeps full trace (toolCalls + reasoningSteps)
    expect(detachedTurns.running(worker.sessionId)).toBeUndefined();
    const persisted = getChatTurns(db, worker.sessionId);
    expect(persisted).toHaveLength(2);
    expect(persisted[1]!.role).toBe("assistant");
    expect(persisted[1]!.content).toBe("BTC spot volume reached $42.5B. Strong institutional inflows.");
    const trace = persisted[1]!.trace;
    expect(trace?.toolCalls).toHaveLength(1);
    expect(trace?.toolCalls?.[0]?.name).toBe("web-search");
    expect(trace?.reasoningSteps).toHaveLength(1);
    expect(trace?.reasoningSteps?.[0]?.thought).toContain("Fetching current BTC volume");
  });

  it("deduplicates overlapping SubAgentActivity (SSE) and EventBus tool/token events for the same subAgentId", () => {
    const row = getGatewayAgent(db, "orchestrator-bot");
    expect(row).toBeTruthy();
    const homeCfg = buildBotHomeChatConfig(row!);

    syncChatSubAgentStreamEvent(db, homeCfg, {
      _tag: "SubAgentActivity",
      run: { key: "sub-dedup-1", name: "eth-scout", parentRunId: "root-99" },
      event: { _tag: "PhaseStarted" },
    });
    syncChatSubAgentStreamEvent(db, homeCfg, {
      _tag: "SubAgentActivity",
      run: { key: "sub-dedup-1", name: "eth-scout", parentRunId: "root-99" },
      event: { _tag: "ToolCallStarted", toolName: "web-search", callId: "c-dup" },
    });
    // Same ToolCallStarted arrives on EventBus too -> must not duplicate
    syncRuntimeSubAgentIngestEvent(db, "eth-scout", "sub-dedup-1", {
      _tag: "ToolCallStarted",
      toolName: "web-search",
      callId: "c-dup",
    });
    syncChatSubAgentStreamEvent(db, homeCfg, {
      _tag: "SubAgentActivity",
      run: { key: "sub-dedup-1", name: "eth-scout", parentRunId: "root-99" },
      event: { _tag: "TextDelta", text: "ETH yield is 3.4%." },
    });
    // Duplicate TextDelta from ingest source must be ignored once stream source claimed text
    syncRuntimeSubAgentIngestEvent(db, "eth-scout", "sub-dedup-1", {
      _tag: "TextDelta",
      text: "ETH yield is 3.4%.",
    });

    const sid = getLiveWorkerSessionId("sub-dedup-1")!;
    const snap = detachedTurns.running(sid)?.liveSnapshot();
    expect(snap?.toolCalls).toHaveLength(1);
    expect(snap?.content).toBe("ETH yield is 3.4%.");
  });
});

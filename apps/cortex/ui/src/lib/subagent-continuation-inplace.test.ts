import { describe, expect, it } from "bun:test";
import { render } from "svelte/server";
import type { PersistedSubAgent } from "@reactive-agents/ui-core";
import {
  collapseContinuedWorkers,
  type BotWorkerRecord,
} from "./bot-workers.js";
import {
  collapseSubAgentLineage,
  restoreSubAgents,
  type ChatSubAgent,
} from "./sub-agent-view.js";
import { floatingRunningSummary } from "./floating-running-pill.js";
import { spawnAgentPillsFromToolCalls } from "./spawn-agent-pill.js";
import type { ChatToolCall, ChatTurn } from "./stores/chat-store.js";

const baseTurn = (over: Partial<ChatTurn> = {}): ChatTurn => ({
  id: 0,
  role: "assistant",
  content: "",
  tokensUsed: 0,
  ts: 0,
  ...over,
});

function makeWorker(over: Partial<BotWorkerRecord> = {}): BotWorkerRecord {
  return {
    id: "wrk_1",
    parentBotId: "bot-1",
    name: "researcher",
    slug: "researcher",
    sessionId: "sess-1",
    status: "failed",
    provider: "ollama",
    model: "mimo-v2.6:latest",
    toolPosture: "auto",
    costUsd: 0.001,
    createdAt: 1000,
    lastActiveAt: 2000,
    subAgentId: "sub-1",
    ...over,
  };
}

describe("In-place subagent continuation (UI hydration, Agents popover, pill strip, sheet)", () => {
  it("defensively collapses continuedFrom BotWorkerRecord lineage into one row with cumulative tokens and latest status", () => {
    const attempt1 = makeWorker({
      id: "wrk_1",
      subAgentId: "sub-1",
      status: "failed",
      tokensUsed: 150,
      costUsd: 0.001,
      createdAt: 1000,
      lastActiveAt: 2000,
    });
    const attempt2 = makeWorker({
      id: "wrk_2",
      slug: "researcher-2",
      subAgentId: "sub-2",
      continuedFrom: "sub-1",
      status: "completed",
      tokensUsed: 250,
      costUsd: 0.002,
      createdAt: 3000,
      lastActiveAt: 4000,
    });

    const collapsed = collapseContinuedWorkers([attempt1, attempt2]);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]!.id).toBe("wrk_1");
    expect(collapsed[0]!.status).toBe("completed");
    expect(collapsed[0]!.tokensUsed).toBe(400);
    expect(collapsed[0]!.costUsd).toBeCloseTo(0.003, 6);
    expect(collapsed[0]!.attempts).toBe(2);

    const summary = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [],
      workers: [attempt1, attempt2],
      now: 5000,
    });
    expect(summary.agentRows).toHaveLength(1);
    expect(summary.agentRows[0]!.status).toBe("completed");
    expect(summary.agentRows[0]!.tokensLabel).toBe("400 tok");
  });

  it("defensively collapses continuedFrom and same-key ChatSubAgent lineage across hydration and Agents popover with cumulative tokens", () => {
    const persisted: PersistedSubAgent[] = [
      {
        run: { key: "sub-1", runId: "r1", name: "researcher", depth: 1 } as PersistedSubAgent["run"],
        status: "failed",
        startedAt: 1000,
        endedAt: 2000,
        tokens: 150,
        output: "Timed out",
        trace: {
          reasoningSteps: [{ iteration: 1, thought: "Trying source A" }],
          toolCalls: [{ id: "tc-1", name: "web-search", iteration: 1, status: "failed" }],
          outcome: { ending: "failed", error: "timeout" },
        },
      },
      {
        run: {
          key: "sub-2",
          runId: "r2",
          name: "researcher",
          depth: 1,
          continuedFrom: "sub-1",
        } as PersistedSubAgent["run"],
        status: "done",
        startedAt: 3000,
        endedAt: 5000,
        tokens: 250,
        output: "BTC is $98,200",
        trace: {
          reasoningSteps: [{ iteration: 1, thought: "Trying source B" }],
          toolCalls: [{ id: "tc-2", name: "web-search", iteration: 1, status: "done" }],
        },
      },
    ];

    const restored = restoreSubAgents(persisted);
    expect(restored).toHaveLength(1);
    expect(restored[0]!.key).toBe("sub-1");
    expect(restored[0]!.status).toBe("done");
    expect(restored[0]!.tokens).toBe(400);
    expect(restored[0]!.attempts).toBe(2);
    expect(restored[0]!.turn.toolCalls).toHaveLength(2);
    expect(restored[0]!.turn.reasoningSteps).toHaveLength(2);

    // Same-key continuation transitioning failed -> running updates in place with preserved cumulative tokens
    const attempt1: ChatSubAgent = {
      key: "sub-1",
      name: "researcher",
      depth: 1,
      status: "failed",
      reason: "timeout",
      startedAt: 1000,
      endedAt: 2000,
      tokens: 150,
      turn: baseTurn({ content: "timeout" }),
    };
    const attempt2Running: ChatSubAgent = {
      key: "sub-1",
      name: "researcher",
      depth: 1,
      status: "running",
      startedAt: 3000,
      tokens: 50,
      turn: baseTurn({ streaming: true, liveText: "retrying..." }),
    };
    const collapsedLive = collapseSubAgentLineage([attempt1, attempt2Running]);
    expect(collapsedLive).toHaveLength(1);
    expect(collapsedLive[0]!.status).toBe("running");
    expect(collapsedLive[0]!.tokens).toBe(200);
    expect(collapsedLive[0]!.attempts).toBe(2);

    const summary = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [],
      subAgents: [attempt1, attempt2Running],
      now: 4000,
    });
    expect(summary.agentRows).toHaveLength(1);
    expect(summary.agentRows[0]!.status).toBe("running");
    expect(summary.agentRows[0]!.tokensLabel).toBe("200 tok");
  });

  it("updates the single existing top sub-agent pill in place when manage-agents continues a failed subagent", () => {
    const calls: ChatToolCall[] = [
      {
        id: "call-spawn-1",
        name: "spawn-agent",
        iteration: 1,
        status: "done",
        args: { name: "researcher", task: "Find BTC price" },
        result: JSON.stringify({
          childId: "sub-1",
          name: "researcher",
          status: "failed",
          success: false,
          error: "timeout",
        }),
      },
      {
        id: "call-continue-1",
        name: "manage-agents",
        iteration: 2,
        status: "running",
        args: { action: "continue", id: "sub-1", message: "Try fallback source" },
      },
    ];

    const pillsRunning = spawnAgentPillsFromToolCalls(calls, []);
    expect(pillsRunning).toHaveLength(1);
    expect(pillsRunning[0]!.name).toBe("researcher");
    expect(pillsRunning[0]!.status).toBe("running");

    const callsCompleted: ChatToolCall[] = [
      calls[0]!,
      {
        ...calls[1]!,
        status: "done",
        result: JSON.stringify({
          id: "sub-1",
          name: "researcher",
          status: "completed",
          continued: true,
          continuedFrom: "sub-1",
          tokensUsed: 400,
        }),
      },
    ];
    const pillsDone = spawnAgentPillsFromToolCalls(callsCompleted, []);
    expect(pillsDone).toHaveLength(1);
    expect(pillsDone[0]!.status).toBe("done");
    expect(pillsDone[0]!.tokens).toBe(400);
    expect(pillsDone[0]!.errorDetail).toBeUndefined();
  });

  it("renders attempt badge and cumulative tokens in SubAgentSessionSheet for a continued subagent", async () => {
    const { default: SubAgentSessionSheet } = await import(
      "./components/chat/SubAgentSessionSheet.svelte"
    );
    const agent: ChatSubAgent = {
      key: "sub-1",
      name: "researcher",
      depth: 1,
      status: "done",
      startedAt: 1000,
      endedAt: 5000,
      tokens: 1400,
      attempts: 2,
      turn: baseTurn({ content: "Final continued answer" }),
    };
    const { body } = render(SubAgentSessionSheet, {
      props: {
        target: { kind: "subagent", agent },
        onClose: () => {},
      },
    });
    expect(body).toContain("1.4k tok");
    expect(body).toContain('data-testid="subagent-attempts-chip"');
    expect(body).toContain("2 attempts");
  });
});

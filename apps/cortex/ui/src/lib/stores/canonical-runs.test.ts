// Run: bun run --cwd apps/cortex/ui test src/lib/stores/canonical-runs.test.ts
import { beforeEach, describe, expect, test } from "bun:test";
import { get } from "svelte/store";
import {
  canonicalRunsStore,
  resolveCanonicalAutonomousRun,
} from "./canonical-runs.js";
import { floatingRunningSummary } from "../floating-running-pill.js";
import type { BotAutonomousRunCard } from "../bot-home-chat.js";

function makeCard(over: Partial<BotAutonomousRunCard> = {}): BotAutonomousRunCard {
  return {
    runId: "01MAT0DQDCHE2ATSMDEJ60A22P",
    agentId: "bot-daily",
    status: "running",
    ending: null,
    startedAt: 1_000,
    completedAt: null,
    durationMs: null,
    tokensUsed: 0,
    costUsd: 0,
    costComplete: true,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    triggerLabel: "Daily brief",
    triggerKind: "cron",
    summary: "Working…",
    ...over,
  };
}

describe("canonicalRunsStore — split-truth terminal state sync (Item 344)", () => {
  beforeEach(() => {
    canonicalRunsStore.reset();
  });

  test("flips popover row, duration, calls, and tokens together on run-completed failed and resists stale running overwrite", () => {
    const staleCard = makeCard({ status: "running", durationMs: null });
    canonicalRunsStore.hydrateFromAutonomousRuns([staleCard]);

    // Backend finalizes the run in 30.1s with failed status, 12 iters, 83,349 tokens
    canonicalRunsStore.reconcileEvent({
      type: "run-completed",
      runId: staleCard.runId,
      ts: 31_100,
      payload: {
        status: "failed",
        durationMs: 30_100,
        totalIterations: 12,
        totalTokens: 83_349,
        toolCalls: 9,
      },
    });

    // Stale polling response still claiming "running" cannot regress terminal truth
    canonicalRunsStore.hydrateFromAutonomousRuns([staleCard]);

    const records = get(canonicalRunsStore);
    const resolved = resolveCanonicalAutonomousRun(staleCard, records);
    expect(resolved.status).toBe("failed");
    expect(resolved.durationMs).toBe(30_100);
    expect(resolved.tokensUsed).toBe(83_349);
    expect(resolved.toolCalls).toBe(9);
    expect(resolved.iterations).toBe(12);

    // Popover immediately drops the failed run from `● N running`
    const summary = floatingRunningSummary({
      autonomousRuns: [staleCard],
      delegationBatches: [],
      canonicalRuns: records,
      now: 300_000,
    });
    expect(summary.runningCount).toBe(0);
    expect(summary.agentRows).toHaveLength(0);
  });

  test("reconciles from RunAssessment when verification flips to errored/failed", () => {
    const card = makeCard({ runId: "run-assess-1", status: "running" });
    canonicalRunsStore.hydrateFromAutonomousRuns([card]);
    canonicalRunsStore.reconcileFromAssessment("run-assess-1", {
      evaluated: true,
      verificationStatus: "errored",
      assessment: { outcome: "failed" } as never,
      entropySeries: [],
      trajectoryShape: "DIVERGING",
      strategy: "reactive",
      tierProfile: null,
    });

    const resolved = resolveCanonicalAutonomousRun(card, get(canonicalRunsStore));
    expect(resolved.status).toBe("failed");
  });

  test("surfaces Paused — waiting on you in popover when a run or subagent has a pending approval", () => {
    const summary = floatingRunningSummary({
      autonomousRuns: [makeCard({ runId: "run-paused-1", status: "running" })],
      delegationBatches: [],
      pendingApprovals: [
        {
          runId: "run-paused-1",
          agentId: "bot-1",
          gateId: "g-1",
          toolName: "shell-execute",
          args: { command: "git push" },
        },
      ],
      now: 5_000,
    });

    expect(summary.visible).toBe(true);
    expect(summary.runningCount).toBe(0);
    expect(summary.label).toBe("1 waiting on you");
    expect(summary.agentRows[0]?.tone).toBe("attention");
    expect(summary.agentRows[0]?.needsApproval).toBe(true);
    expect(summary.agentRows[0]?.summary).toBe("Paused — waiting on you");
  });

  test("P2-5: clears or replaces stale Autonomous run in progress summary on completed, failed, and stopped transitions", () => {
    for (const [status, errorMessage, expected] of [
      ["completed", undefined, ""],
      ["failed", "Rate limit exceeded", "Rate limit exceeded"],
      ["failed", undefined, "Run failed"],
      ["stopped", undefined, "Run stopped"],
    ] as const) {
      canonicalRunsStore.reset();
      const card = makeCard({
        runId: `run-stale-${status}-${errorMessage ? "err" : "plain"}`,
        status: "live",
        summary: "Autonomous run in progress…",
      });
      canonicalRunsStore.hydrateFromAutonomousRuns([card]);
      canonicalRunsStore.reconcileEvent({
        type: "run-completed",
        runId: card.runId,
        ts: 12_000,
        payload: {
          status,
          durationMs: 11_000,
          ...(errorMessage ? { error: errorMessage } : {}),
        },
      });
      const resolved = resolveCanonicalAutonomousRun(card, get(canonicalRunsStore));
      expect(resolved.status).toBe(status);
      expect(resolved.summary).toBe(expected);
      expect(resolved.summary.toLowerCase()).not.toContain("in progress");
    }
  });

  test("P2-1 & P2-2: reconciles user-stop, AgentStopped, AgentStarted, and TaskFailed WS events truthfully", () => {
    canonicalRunsStore.reset();
    canonicalRunsStore.reconcileEvent({
      type: "AgentStarted",
      runId: "run-ws-1",
      agentId: "bot-ws",
      ts: 1_000,
    });
    expect(get(canonicalRunsStore)["run-ws-1"]?.status).toBe("running");
    expect(get(canonicalRunsStore)["run-ws-1"]?.agentId).toBe("bot-ws");

    canonicalRunsStore.reconcileEvent({
      type: "AgentCompleted",
      runId: "run-ws-1",
      agentId: "bot-ws",
      ts: 2_000,
      payload: { success: false, terminatedBy: "user-stop" },
    });
    expect(get(canonicalRunsStore)["run-ws-1"]?.status).toBe("stopped");
    expect(get(canonicalRunsStore)["run-ws-1"]?.settledLive).toBe(true);

    canonicalRunsStore.reconcileEvent({
      type: "AgentStopped",
      runId: "run-ws-2",
      agentId: "bot-ws",
      ts: 3_000,
    });
    expect(get(canonicalRunsStore)["run-ws-2"]?.status).toBe("stopped");
    expect(get(canonicalRunsStore)["run-ws-2"]?.settledLive).toBe(true);

    canonicalRunsStore.reconcileEvent({
      type: "TaskFailed",
      runId: "run-ws-3",
      agentId: "bot-ws",
      ts: 4_000,
      payload: { error: "upstream 500" },
    });
    expect(get(canonicalRunsStore)["run-ws-3"]?.status).toBe("failed");
    expect(get(canonicalRunsStore)["run-ws-3"]?.errorMessage).toBe("upstream 500");
    expect(get(canonicalRunsStore)["run-ws-3"]?.settledLive).toBe(true);
  });
});

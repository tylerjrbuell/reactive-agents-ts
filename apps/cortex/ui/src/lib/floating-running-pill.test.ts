import { describe, expect, test } from "bun:test";
import { floatingRunningSummary } from "./floating-running-pill.js";
import type { BotAutonomousRunCard } from "./bot-home-chat.js";
import type { FleetDelegationBatch } from "./fleet-team.js";

function makeRun(runId: string, status: string): BotAutonomousRunCard {
  return {
    runId,
    agentId: "bot-1",
    status,
    ending: null,
    startedAt: 1000,
    completedAt: status === "running" || status === "live" ? null : 2000,
    durationMs: status === "running" || status === "live" ? null : 1000,
    tokensUsed: 100,
    costUsd: 0.001,
    costComplete: true,
    provider: "anthropic",
    model: "claude-sonnet-4",
    triggerLabel: "Schedule",
    triggerKind: "schedule",
    summary: "Working",
  };
}

function makeBatch(batchId: string, legStatuses: readonly string[]): FleetDelegationBatch {
  return {
    batchId,
    orchestratorAgentId: "bot-1",
    orchestratorRunId: "orch-run-1",
    pattern: "parallel",
    status: legStatuses.some((s) => s === "running" || s === "live") ? "running" : "completed",
    createdAt: 1000,
    completedAt: null,
    totalTokens: 100,
    totalCostUsd: 0.001,
    legs: legStatuses.map((status, idx) => ({
      legId: `${batchId}-leg-${idx}`,
      peerAgentId: `peer-${idx}`,
      peerName: `Peer ${idx}`,
      role: "worker",
      status: status as "running" | "completed" | "failed" | "pending",
      runId: `leg-run-${idx}`,
      prompt: "Check status",
      summary: null,
      tokensUsed: 50,
      costUsd: 0.0005,
      startedAt: 1000,
      completedAt: status === "running" ? null : 2000,
      durationMs: status === "running" ? null : 1000,
      depth: 1,
    })),
  } as unknown as FleetDelegationBatch;
}

describe("floating-running-pill", () => {
  test("is hidden when no autonomous runs or delegation legs are active", () => {
    const out = floatingRunningSummary({
      autonomousRuns: [makeRun("r1", "completed")],
      delegationBatches: [makeBatch("b1", ["completed"])],
    });
    expect(out.visible).toBe(false);
    expect(out.count).toBe(0);
  });

  test("counts active autonomous runs and selects the first active run as target", () => {
    const active = makeRun("r-live", "running");
    const out = floatingRunningSummary({
      autonomousRuns: [makeRun("r1", "completed"), active],
      delegationBatches: [],
    });
    expect(out.visible).toBe(true);
    expect(out.count).toBe(1);
    expect(out.label).toBe("1 running");
    expect(out.target).toEqual({ kind: "run", run: active });
  });

  test("counts active delegation legs alongside active autonomous runs", () => {
    const batch = makeBatch("b-live", ["running", "running", "completed"]);
    const out = floatingRunningSummary({
      autonomousRuns: [makeRun("r-live", "live")],
      delegationBatches: [batch],
    });
    expect(out.visible).toBe(true);
    expect(out.count).toBe(3);
    expect(out.label).toBe("3 running");
  });

  test("falls back to delegation target when only delegation legs are running", () => {
    const batch = makeBatch("b-live", ["completed", "running"]);
    const out = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [batch],
    });
    expect(out.visible).toBe(true);
    expect(out.count).toBe(1);
    expect(out.target?.kind).toBe("delegation");
  });
});

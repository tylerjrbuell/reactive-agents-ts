import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { floatingRunningSummary } from "./floating-running-pill.js";
import type { BotAutonomousRunCard } from "./bot-home-chat.js";
import type { FleetDelegationBatch } from "./fleet-team.js";
import type { BackgroundProcessWire } from "./stores/process-watcher.js";
import type { ChatSubAgent } from "./sub-agent-view.js";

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

  test("combines Agents and Background processes into two sections with total running count", () => {
    const subAgent: ChatSubAgent = {
      key: "sa-1",
      name: "Market researcher",
      depth: 1,
      status: "running",
      startedAt: 1_000,
      turn: {
        id: 1,
        role: "assistant",
        content: "",
        tokensUsed: 0,
        ts: 1_000,
        toolCalls: [{ id: "tc-1", name: "web-search", status: "running", iteration: 1 }],
      } as unknown as ChatSubAgent["turn"],
    };
    const procs: BackgroundProcessWire[] = [
      {
        id: "proc-live",
        label: "Vite dev server",
        command: "bun run dev",
        isDaemon: true,
        status: "running",
        startedAt: 1_000,
        durationMs: 5_000,
        lastLine: "ready",
        tail: "ready",
        truncated: false,
        canStop: true,
      },
      {
        id: "proc-done",
        label: "Test suite",
        command: "bun test",
        isDaemon: false,
        status: "completed",
        exitCode: 0,
        startedAt: 500,
        endedAt: 1_500,
        durationMs: 1_000,
        lastLine: "42 pass",
        tail: "42 pass",
        truncated: false,
        canStop: false,
      },
    ];

    const out = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [],
      subAgents: [subAgent],
      processes: procs,
      now: 11_000,
    });

    expect(out.visible).toBe(true);
    expect(out.runningAgentCount).toBe(1);
    expect(out.runningProcessCount).toBe(1);
    expect(out.runningCount).toBe(2);
    expect(out.label).toBe("2 running");
    expect(out.hasBothSections).toBe(true);
    expect(out.agentRows).toHaveLength(1);
    expect(out.agentRows[0]?.kind).toBe("subagent");
    expect(out.processRows).toHaveLength(2);
    expect(out.processRows[0]?.id).toBe("proc-live");
    expect(out.processRows[0]?.canStop).toBe(true);
    expect(out.processRows[1]?.exitCode).toBe(0);
    expect(out.processRows[1]?.canStop).toBe(false);
  });

  test("renders unified popover with Agents, hairline divider, Background processes, log viewer, and Stop", () => {
    const pillSrc = readFileSync(
      resolve(import.meta.dir, "components/chat/FloatingRunningPill.svelte"),
      "utf8",
    );
    const procRowSrc = readFileSync(
      resolve(import.meta.dir, "components/chat/FloatingProcessRow.svelte"),
      "utf8",
    );
    const overlaysSrc = readFileSync(
      resolve(import.meta.dir, "components/chat/ChatComposerOverlays.svelte"),
      "utf8",
    );
    const homeChatSrc = readFileSync(
      resolve(import.meta.dir, "components/autonomics/BotHomeChatTab.svelte"),
      "utf8",
    );

    expect(pillSrc).toContain('data-testid="floating-popover-agents-section"');
    expect(pillSrc).toContain('data-testid="floating-popover-divider"');
    expect(pillSrc).toContain('data-testid="floating-popover-processes-section"');
    expect(pillSrc).toContain("FloatingProcessRow");
    expect(procRowSrc).toContain('data-testid="process-log-viewer-');
    expect(procRowSrc).toContain('data-testid="process-stop-btn-');
    expect(procRowSrc).toContain("fetchProcessOutput");
    expect(procRowSrc).toContain("stopBackgroundProcess");
    expect(overlaysSrc).toContain("<FloatingRunningPill");
    expect(homeChatSrc).toContain("<ChatPanel");
  });
});

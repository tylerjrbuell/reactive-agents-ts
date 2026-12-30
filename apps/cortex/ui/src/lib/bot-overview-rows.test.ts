import { describe, expect, test } from "bun:test";
import {
  formatCompactAge,
  formatNextTriggerCountdown,
  groupBotRuns,
  reconcileBotAutonomousRuns,
  reconcileBotOverviewEntry,
  sliceCompletedRuns,
} from "./bot-overview-rows.js";
import { autonomicStatusBadge, type AutonomicEntry } from "./autonomics.js";
import type { CanonicalRunRecord } from "./stores/canonical-runs.js";
import type { BotAutonomousRunCard } from "./bot-home-chat.js";
import type { TriggerRecord } from "./triggers.js";

function makeRun(id: string, status: string, startedAt: number): BotAutonomousRunCard {
  return {
    runId: id,
    agentId: "bot-1",
    status,
    ending: null,
    startedAt,
    completedAt: status === "running" || status === "live" ? null : startedAt + 5_000,
    durationMs: status === "running" || status === "live" ? null : 5_000,
    tokensUsed: 420,
    costUsd: 0.002,
    costComplete: true,
    provider: "anthropic",
    model: "claude-sonnet-4",
    triggerLabel: "Scheduled check",
    triggerKind: "schedule",
    summary: `Summary for ${id}`,
  };
}

function makeTrigger(partial: Partial<TriggerRecord> & Pick<TriggerRecord, "id" | "name" | "kind" | "enabled">): TriggerRecord {
  return {
    autonomicId: "bot-1",
    config: {},
    matchers: { logic: "and", conditions: [] },
    flowControl: {},
    promptTemplate: "Run check",
    firedCount: 0,
    suppressedCount: 0,
    lastFiredAt: null,
    lastOutcome: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...partial,
  };
}

describe("bot-overview-rows", () => {
  test("groupBotRuns separates in-progress from completed/failed runs", () => {
    const runs = [
      makeRun("r1", "running", 1000),
      makeRun("r2", "completed", 900),
      makeRun("r3", "failed", 800),
      makeRun("r4", "live", 1100),
    ];
    const grouped = groupBotRuns(runs);
    expect(grouped.inProgress.map((r) => r.runId)).toEqual(["r1", "r4"]);
    expect(grouped.completed.map((r) => r.runId)).toEqual(["r2", "r3"]);
  });

  test("sliceCompletedRuns caps at 5 by default and reports hiddenCount for Show N more", () => {
    const runs = Array.from({ length: 8 }, (_, i) => makeRun(`r-${i + 1}`, "completed", 1000 - i));
    const collapsed = sliceCompletedRuns(runs, false, 5);
    expect(collapsed.visible).toHaveLength(5);
    expect(collapsed.hiddenCount).toBe(3);

    const expanded = sliceCompletedRuns(runs, true, 5);
    expect(expanded.visible).toHaveLength(8);
    expect(expanded.hiddenCount).toBe(0);
  });

  test("formatCompactAge renders tabular-friendly relative ages and short dates", () => {
    const now = Date.UTC(2026, 11, 21, 15, 0, 0);
    expect(formatCompactAge(now - 20_000, now)).toBe("now");
    expect(formatCompactAge(now - 10 * 60_000, now)).toBe("10m");
    expect(formatCompactAge(now - 3 * 3_600_000, now)).toBe("3h");
    expect(formatCompactAge(now - 2 * 86_400_000, now)).toBe("2d");
    expect(formatCompactAge(Date.UTC(2026, 10, 28, 12, 0, 0), now)).toBe("Nov 28");
  });

  test("formatNextTriggerCountdown formats interval countdowns, paused state, and event triggers", () => {
    const now = Date.UTC(2026, 11, 21, 15, 0, 0);
    const intervalTrig = makeTrigger({
      id: "t1",
      name: "Poll inbox",
      kind: "schedule",
      enabled: true,
      config: { intervalSeconds: 600 },
      lastFiredAt: now - 240_000,
    });
    expect(formatNextTriggerCountdown(intervalTrig, now)).toBe("in 6m");

    const pausedTrig = makeTrigger({
      id: "t2",
      name: "Nightly sweep",
      kind: "schedule",
      enabled: false,
      config: { cron: "0 2 * * *" },
    });
    expect(formatNextTriggerCountdown(pausedTrig, now)).toBe("Paused");

    const eventTrig = makeTrigger({
      id: "t3",
      name: "On PR merged",
      kind: "event",
      enabled: true,
      config: { eventName: "github.pr.merged" },
    });
    expect(formatNextTriggerCountdown(eventTrig, now)).toBe("On event");

    const cronStepTrig = makeTrigger({
      id: "t4",
      name: "Every 15m",
      kind: "schedule",
      enabled: true,
      config: { cron: "*/15 * * * *" },
    });
    expect(formatNextTriggerCountdown(cronStepTrig, now)).toMatch(/^in \d+m$/);
  });

  test("P2-5: settled canonical run clears In progress placeholder and reconciles Running badge", () => {
    const staleRunning: BotAutonomousRunCard = {
      ...makeRun("run-auto-1", "running", 1_000),
      summary: "Autonomous run in progress...",
      completedAt: null,
      durationMs: null,
      tokensUsed: 0,
    };
    const canonicalCompleted: Record<string, CanonicalRunRecord> = {
      "run-auto-1": {
        runId: "run-auto-1",
        status: "completed",
        startedAt: 1_000,
        completedAt: 9_500,
        durationMs: 8_500,
        tokensUsed: 1_250,
        toolCalls: 3,
        iterations: 2,
        summary: "Published weekly digest",
      },
    };

    const reconciled = reconcileBotAutonomousRuns([staleRunning], canonicalCompleted);
    const grouped = groupBotRuns(reconciled);
    expect(grouped.inProgress).toHaveLength(0);
    expect(grouped.completed).toHaveLength(1);
    expect(grouped.completed[0]?.status).toBe("completed");
    expect(grouped.completed[0]?.summary).toBe("Published weekly digest");
    expect(grouped.completed[0]?.durationMs).toBe(8_500);

    const staleEntry = {
      id: "bot-1",
      name: "Digest Bot",
      status: "active",
      processRunning: true,
      summary: { pendingGateCount: 0, needsYouCount: 0, pendingWaitCount: 0 },
    } as unknown as AutonomicEntry;

    expect(autonomicStatusBadge(staleEntry).label).toBe("Running");
    const reconciledEntry = reconcileBotOverviewEntry(staleEntry, [staleRunning], reconciled);
    expect(reconciledEntry.processRunning).toBe(false);
    expect(autonomicStatusBadge(reconciledEntry).label).toBe("Active");

    // Failed autonomous run also clears placeholder and settles cleanly
    const canonicalFailed: Record<string, CanonicalRunRecord> = {
      "run-auto-1": {
        runId: "run-auto-1",
        status: "failed",
        startedAt: 1_000,
        completedAt: 4_000,
        durationMs: 3_000,
        tokensUsed: 300,
        toolCalls: 1,
        iterations: 1,
        summary: "Autonomous run in progress...",
        errorMessage: "Rate limit exceeded",
      },
    };
    const reconciledFailed = reconcileBotAutonomousRuns([staleRunning], canonicalFailed);
    expect(groupBotRuns(reconciledFailed).inProgress).toHaveLength(0);
    expect(reconciledFailed[0]?.status).toBe("failed");
    expect(reconciledFailed[0]?.summary).toBe("Rate limit exceeded");
  });

  test("P2-2: live WS canonical run updates immediately reconcile entry.processRunning even when rawRuns is empty", () => {
    const staleEntry = {
      id: "bot-ws-1",
      name: "Live Bot",
      status: "active",
      processRunning: true,
      summary: { pendingGateCount: 0, needsYouCount: 0, pendingWaitCount: 0 },
    } as unknown as AutonomicEntry;

    // Live WS AgentStopped settles the run -> clears stale Running badge immediately without rawRuns refresh
    const canonicalStopped: Record<string, CanonicalRunRecord> = {
      "run-live-1": {
        runId: "run-live-1",
        agentId: "bot-ws-1",
        status: "stopped",
        startedAt: 1_000,
        completedAt: 2_500,
        tokensUsed: 0,
        toolCalls: 0,
        iterations: 1,
        settledLive: true,
      },
    };
    const cleared = reconcileBotOverviewEntry(staleEntry, [], [], canonicalStopped);
    expect(cleared.processRunning).toBe(false);
    expect(autonomicStatusBadge(cleared).label).toBe("Active");

    // Live WS AgentStarted activates Running immediately on an idle entry
    const idleEntry = { ...staleEntry, processRunning: false } as AutonomicEntry;
    const canonicalStarted: Record<string, CanonicalRunRecord> = {
      "run-live-2": {
        runId: "run-live-2",
        agentId: "bot-ws-1",
        status: "running",
        startedAt: 3_000,
        tokensUsed: 0,
        toolCalls: 0,
        iterations: 0,
      },
    };
    const started = reconcileBotOverviewEntry(idleEntry, [], [], canonicalStarted);
    expect(started.processRunning).toBe(true);
    expect(autonomicStatusBadge(started).label).toBe("Running");
  });

  test("P2-1: reconcileBotAutonomousRuns merges newly arrived canonicalRuns for botId sorted newest-first", () => {
    const existing = [makeRun("run-old", "completed", 1_000)];
    const canonical: Record<string, CanonicalRunRecord> = {
      "run-live-new": {
        runId: "run-live-new",
        agentId: "bot-1",
        status: "completed",
        startedAt: 5_000,
        completedAt: 7_500,
        durationMs: 2_500,
        tokensUsed: 900,
        toolCalls: 2,
        iterations: 2,
        summary: "Fresh WS completed run",
        settledLive: true,
      },
      "run-other-bot": {
        runId: "run-other-bot",
        agentId: "bot-other",
        status: "completed",
        startedAt: 9_000,
        completedAt: 9_500,
        tokensUsed: 100,
        toolCalls: 1,
        iterations: 1,
        summary: "Other bot run",
      },
    };

    const merged = reconcileBotAutonomousRuns(existing, canonical, "bot-1");
    expect(merged.map((r) => r.runId)).toEqual(["run-live-new", "run-old"]);
    expect(merged[0]?.summary).toBe("Fresh WS completed run");
    expect(merged[0]?.durationMs).toBe(2_500);
    expect(groupBotRuns(merged).completed.map((r) => r.runId)).toEqual(["run-live-new", "run-old"]);
  });
});

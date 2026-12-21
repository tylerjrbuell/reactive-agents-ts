import { describe, expect, test } from "bun:test";
import {
  formatCompactAge,
  formatNextTriggerCountdown,
  groupBotRuns,
  sliceCompletedRuns,
} from "./bot-overview-rows.js";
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
});

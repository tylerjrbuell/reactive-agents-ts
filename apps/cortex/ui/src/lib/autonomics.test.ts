import { describe, expect, it } from "bun:test";
import {
  SCHEDULE_PRESETS,
  autonomicStatusBadge,
  cronForPreset,
  describeCron,
  formatTriggerSummary,
  policySummaryToPosture,
  postureLabel,
  postureToAutonomy,
  resolveAutonomicTriggerMode,
  schedulePresetForCron,
  slugifyAutonomicId,
  validateAutonomicDraft,
  type AutonomicEntry,
} from "./autonomics.js";

function baseEntry(overrides: Partial<AutonomicEntry> = {}): AutonomicEntry {
  return {
    id: "pr-triage",
    name: "PR Triage",
    configured: true,
    status: "active",
    manifest: null,
    policySummary: {
      defaultAction: "deny",
      toolRuleCount: 3,
      allowedTools: ["file-read"],
      deniedTools: ["shell-execute"],
      requireApprovalTools: ["file-write"],
    },
    provider: "ollama",
    model: "qwen3:8b",
    systemPrompt: "Check diffs",
    prompt: "Run checks",
    trigger: { mode: "manual" },
    schedule: null,
    processRunning: false,
    lastFiredAt: null,
    lastRunAt: null,
    runCount: 0,
    createdAt: 1,
    updatedAt: 1,
    summary: {
      workItemCount: 0,
      pendingGateCount: 0,
      pendingWaitCount: 0,
      activeCount: 0,
      needsYouCount: 0,
      lastStimulusAt: null,
      lastStimulusOutcome: null,
      lastUpdatedAt: null,
    },
    ...overrides,
  };
}

describe("autonomics UI helpers", () => {
  it("slugifies names into valid BotHome IDs", () => {
    expect(slugifyAutonomicId("PR Triage Bot!")).toBe("pr-triage-bot");
    expect(slugifyAutonomicId("  __Deploy_Watcher 2  ")).toBe("deploy_watcher-2");
    expect(slugifyAutonomicId("")).toBe("");
  });

  it("maps posture presets to BotHome autonomy config and back", () => {
    const readOnly = postureToAutonomy("read-only");
    expect(readOnly.defaultAction).toBe("allow");
    expect(readOnly.tools?.deny).toContain("shell-execute");

    const auto = postureToAutonomy("auto");
    expect(auto.defaultAction).toBe("allow");
    expect(auto.tools?.requireApproval).toContain("shell-execute");

    const explicit = postureToAutonomy("explicit");
    expect(explicit.defaultAction).toBe("deny");

    expect(
      policySummaryToPosture({
        defaultAction: "allow",
        toolRuleCount: 2,
        allowedTools: [],
        deniedTools: [],
        requireApprovalTools: ["shell-execute"],
      }),
    ).toBe("auto");
    expect(
      policySummaryToPosture({
        defaultAction: "deny",
        toolRuleCount: 2,
        allowedTools: ["file-read"],
        deniedTools: [],
        requireApprovalTools: ["shell-execute"],
      }),
    ).toBe("explicit");
    expect(postureLabel(null)).toBe("External ledger");
  });

  it("formats trigger summaries and status badges", () => {
    expect(formatTriggerSummary({ mode: "manual" }, null)).toBe("Manual");
    expect(formatTriggerSummary({ mode: "manual" }, "*/15 * * * *")).toBe("Every 15 minutes");
    expect(resolveAutonomicTriggerMode({ trigger: null, schedule: "*/15 * * * *" })).toBe("schedule");
    expect(resolveAutonomicTriggerMode({ trigger: { mode: "manual" }, schedule: "*/15 * * * *" })).toBe("schedule");
    expect(resolveAutonomicTriggerMode({ trigger: { mode: "event", event: "github.pr.opened" }, schedule: null })).toBe("event");
    expect(resolveAutonomicTriggerMode({ trigger: null, schedule: null })).toBe("manual");
    expect(formatTriggerSummary({ mode: "schedule", schedule: "0 9 * * *" }, null)).toBe("Daily at 9:00 AM");
    expect(formatTriggerSummary({ mode: "schedule", schedule: "15 4 * * *" }, null)).toBe("Cron: 15 4 * * *");
    expect(formatTriggerSummary({ mode: "event", event: "github.pr.opened" }, null)).toBe("Event: github.pr.opened");

    expect(SCHEDULE_PRESETS.some((p) => p.value === "custom")).toBe(true);
    expect(schedulePresetForCron("0 * * * *")).toBe("hourly");
    expect(schedulePresetForCron("0 9 * * 1-5")).toBe("weekdays-9am");
    expect(schedulePresetForCron("15 4 * * *")).toBe("custom");
    expect(cronForPreset("hourly", "0 9 * * *")).toBe("0 * * * *");
    expect(cronForPreset("custom", " 15  4 * * * ")).toBe("15 4 * * *");
    expect(describeCron("0 9 * * 1")).toBe("Weekly on Monday at 9:00 AM");

    expect(autonomicStatusBadge(baseEntry()).label).toBe("Active");
    expect(autonomicStatusBadge(baseEntry({ status: "paused" })).label).toBe("Paused");
    expect(autonomicStatusBadge(baseEntry({ processRunning: true })).tone).toBe("accent");
    expect(
      autonomicStatusBadge(
        baseEntry({
          summary: {
            ...baseEntry().summary,
            pendingGateCount: 2,
          },
        }),
      ),
    ).toEqual({ label: "2 pending", tone: "warn" });
  });

  it("validates create/edit drafts", () => {
    expect(
      validateAutonomicDraft({
        id: "ok-id",
        name: "OK Bot",
        triggerMode: "manual",
        schedule: "",
        eventName: "",
        editing: false,
      }),
    ).toBeNull();
    expect(
      validateAutonomicDraft({
        id: "Bad ID",
        name: "Bad",
        triggerMode: "manual",
        schedule: "",
        eventName: "",
        editing: false,
      }),
    ).toContain("ID must be");
    expect(
      validateAutonomicDraft({
        id: "ok-id",
        name: "Cron",
        triggerMode: "schedule",
        schedule: "",
        eventName: "",
        editing: false,
      }),
    ).toContain("cron");
    expect(
      validateAutonomicDraft({
        id: "ok-id",
        name: "Evt",
        triggerMode: "event",
        schedule: "",
        eventName: "   ",
        editing: false,
      }),
    ).toContain("event name");
  });
});

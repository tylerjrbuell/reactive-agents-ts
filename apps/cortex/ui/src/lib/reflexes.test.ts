import { describe, expect, it } from "bun:test";
import {
  AUTONOMIC_ARCHETYPES,
  REFLEX_DELIVERY_OPTIONS,
  REFLEX_RUN_CONTEXT_OPTIONS,
  REFLEX_STIMULUS_MODES,
  applyArchetypeToDraft,
  buildEditReflexInChatPrompt,
  buildReflexArcSummary,
  defaultKindForStimulusMode,
  formatLastVerdict,
  formatNextRunAt,
  formatReflexCost,
  formatReflexSpendSummary,
  formatFiringDuration,
  stimulusModeForKind,
} from "./reflexes.js";
import { buildTriggerPayload, createTriggerDraft } from "./trigger-builder-draft.js";

describe("reflexes pure helpers & Starter Archetypes", () => {
  it("applies Starter Archetype defaults without clobbering user-edited SOUL or purpose", () => {
    const engineer = AUTONOMIC_ARCHETYPES.find((a) => a.id === "engineer")!;
    const fresh = applyArchetypeToDraft(
      { description: "", systemPrompt: "", posture: "read-only" },
      engineer,
      { soulEditedByUser: false, purposeEditedByUser: false },
    );
    expect(fresh.description).toBe(engineer.purpose);
    expect(fresh.systemPrompt).toBe(engineer.soul);
    expect(fresh.posture).toBe("auto");
    expect(fresh.role).toBe("specialist");

    const orchestrator = AUTONOMIC_ARCHETYPES.find((a) => a.id === "orchestrator")!;
    const orchDraft = applyArchetypeToDraft(
      { description: "", systemPrompt: "", posture: "read-only", role: "specialist" },
      orchestrator,
      { soulEditedByUser: false, purposeEditedByUser: false },
    );
    expect(orchDraft.role).toBe("orchestrator");
    expect(orchDraft.posture).toBe("auto");

    const preserved = applyArchetypeToDraft(
      {
        description: "My custom purpose",
        systemPrompt: "Custom SOUL instructions written by me.",
        posture: "read-only",
      },
      engineer,
      { soulEditedByUser: true, purposeEditedByUser: true },
    );
    expect(preserved.description).toBe("My custom purpose");
    expect(preserved.systemPrompt).toBe("Custom SOUL instructions written by me.");
    expect(preserved.posture).toBe("auto");
  });

  it("maps Stimulus Studio modes cleanly to and from TriggerKind", () => {
    expect(REFLEX_STIMULUS_MODES.map((m) => m.id)).toEqual([
      "schedule",
      "connector",
      "event",
      "webhook",
      "local-watch",
      "manual",
    ]);
    expect(stimulusModeForKind("mcp_poll")).toBe("connector");
    expect(stimulusModeForKind("condition")).toBe("event");
    expect(stimulusModeForKind("local_watch")).toBe("local-watch");
    expect(defaultKindForStimulusMode("connector")).toBe("mcp_poll");
    expect(defaultKindForStimulusMode("schedule")).toBe("schedule");
    expect(REFLEX_RUN_CONTEXT_OPTIONS.length).toBe(3);
    expect(REFLEX_DELIVERY_OPTIONS.length).toBe(3);
  });

  it("builds a live 4-node Reflex Arc Strip summary and preserves execution fields in payload", () => {
    const draft = createTriggerDraft({
      editing: null,
      defaultAutonomicId: "research-scout",
      firstAutonomicId: "research-scout",
      catalog: [],
    });
    draft.name = "Daily arXiv scan";
    draft.kind = "schedule";
    draft.customCron = "0 9 * * 1-5";
    draft.runContext = "home-chat";
    draft.modelOverrideMode = "override";
    draft.overrideProvider = "openai";
    draft.overrideModel = "gpt-4o-mini";
    draft.deliveryTarget = "silent-unless-alert";
    draft.letAutonomicReact = true;
    draft.precheckCommand = "git status --porcelain";
    draft.precheckTimeoutMs = "5000";
    draft.coalesceWindowMs = "30000";
    draft.maxConsecutiveFailures = "4";

    const arc = buildReflexArcSummary(draft, "Research Scout");
    expect(arc.stimulus).toContain("Weekdays");
    expect(arc.gate).toBe("0-tok gate · 30s coalesce");
    expect(arc.autonomic).toBe("Research Scout");
    expect(arc.delivery).toBe("Silent unless alert · reacts");

    const payload = buildTriggerPayload(draft);
    expect(payload.config?.runContext).toBe("home-chat");
    expect(payload.config?.modelOverride).toEqual({ provider: "openai", model: "gpt-4o-mini" });
    expect(payload.config?.delivery).toEqual({
      target: "silent-unless-alert",
      letAutonomicReact: true,
    });
    expect(payload.flowControl?.precheckEnabled).toBe(true);
    expect(payload.flowControl?.precheckCommand).toBe("git status --porcelain");
    expect(payload.flowControl?.precheckTimeoutMs).toBe(5000);
    expect(payload.flowControl?.coalesceWindowMs).toBe(30000);
    expect(payload.flowControl?.maxConsecutiveFailures).toBe(4);
  });

  it("generates structured Edit-in-chat prompt and formats telemetry cleanly", () => {
    const prompt = buildEditReflexInChatPrompt({
      title: "PR review watch",
      kind: "mcp_poll",
      prompt: "Summarize new PRs",
      spec: "github · list_prs",
      reflexId: "ref-1",
    });
    expect(prompt).toContain("PR review watch");
    expect(prompt).toContain("ref-1");
    expect(prompt).toContain("upsert_trigger");

    const now = 1_700_000_000_000;
    expect(formatNextRunAt(now + 15 * 60_000, true, "schedule", now)).toBe("in 15m");
    expect(formatNextRunAt(now + 15 * 60_000, false, "schedule", now)).toBe("Paused");
    expect(formatLastVerdict("suppressed")).toEqual({ label: "Suppressed", tone: "warn" });
    expect(formatLastVerdict("matched")).toEqual({ label: "Fired", tone: "ok" });
    expect(formatReflexCost(0.0042)).toBe("$0.0042");
    expect(formatReflexCost(null)).toBe("—");
    expect(
      formatReflexSpendSummary({ totalCostUsd: 0.025, totalTokensUsed: 2400, spend24hUsd: 0.01 }),
    ).toBe("$0.025 ($0.010 24h) · 2.4k tok");
    expect(formatReflexSpendSummary({ totalCostUsd: 0, totalTokensUsed: 0, lastCostUsd: null })).toBeNull();
    expect(formatFiringDuration(450)).toBe("450ms");
    expect(formatFiringDuration(2350)).toBe("2.4s");
    expect(formatFiringDuration(95_000)).toBe("1m 35s");
    expect(formatFiringDuration(null)).toBeNull();
  });
});

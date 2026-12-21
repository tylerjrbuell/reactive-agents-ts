import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  formatWorkDuration,
  shouldCollapseWorkAccordion,
  workStepSummary,
} from "./work-step-accordion.js";

describe("work-step-accordion", () => {
  test("formatWorkDuration formats milliseconds, seconds, and minutes concisely", () => {
    expect(formatWorkDuration(450)).toBe("<1s");
    expect(formatWorkDuration(1400)).toBe("1.4s");
    expect(formatWorkDuration(12_000)).toBe("12s");
    expect(formatWorkDuration(75_000)).toBe("1m 15s");
    expect(formatWorkDuration(120_000)).toBe("2m");
  });

  test("workStepSummary produces 'Worked for 12s' for completed multi-step work", () => {
    const out = workStepSummary({
      streaming: false,
      hasThinking: true,
      toolCallCount: 3,
      stepCount: 2,
      failedCount: 0,
      durationMs: 12_000,
    });
    expect(out.visible).toBe(true);
    expect(out.live).toBe(false);
    expect(out.label).toBe("Worked for 12s");
    expect(out.detail).toBe("3 tools");
  });

  test("workStepSummary produces 'Working for 4s' when streaming", () => {
    const out = workStepSummary({
      streaming: true,
      hasThinking: false,
      toolCallCount: 1,
      stepCount: 1,
      failedCount: 0,
      durationMs: 4_000,
    });
    expect(out.visible).toBe(true);
    expect(out.live).toBe(true);
    expect(out.label).toBe("Working for 4s");
  });

  test("workStepSummary falls back to step/tool counts when duration is absent", () => {
    const out = workStepSummary({
      streaming: false,
      hasThinking: false,
      toolCallCount: 2,
      stepCount: 2,
      failedCount: 1,
      durationMs: undefined,
    });
    expect(out.visible).toBe(true);
    expect(out.label).toBe("Worked · 2 tools");
    expect(out.failedCount).toBe(1);
  });

  test("workStepSummary is hidden when there is no thinking or tool work", () => {
    const out = workStepSummary({
      streaming: false,
      hasThinking: false,
      toolCallCount: 0,
      stepCount: 0,
      failedCount: 0,
      durationMs: undefined,
    });
    expect(out.visible).toBe(false);
  });

  test("shouldCollapseWorkAccordion defaults collapsed for finished turns and respects explicit toggle", () => {
    expect(shouldCollapseWorkAccordion({ live: false, pinnedOpen: null })).toBe(true);
    expect(shouldCollapseWorkAccordion({ live: true, pinnedOpen: null })).toBe(false);
    expect(shouldCollapseWorkAccordion({ live: false, pinnedOpen: true })).toBe(false);
    expect(shouldCollapseWorkAccordion({ live: true, pinnedOpen: false })).toBe(true);
  });

  test("ChatTranscript wires the collapsible work-step accordion", () => {
    const src = readFileSync(
      resolve(import.meta.dir, "components/ChatTranscript.svelte"),
      "utf8",
    );
    expect(src).toContain("work-step-accordion");
    expect(src).toContain("work-step-toggle");
    expect(src).toContain("workStepSummary");
  });
});

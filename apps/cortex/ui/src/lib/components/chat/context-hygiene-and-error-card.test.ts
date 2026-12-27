// Run: bun run repo test apps/cortex/ui/src/lib/components/chat/context-hygiene-and-error-card.test.ts
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import {
  compactionPillLabel,
  preTurnCompactionNudge,
} from "$lib/chat-compaction.js";

const indicatorFile = join(import.meta.dir, "ChatCompactionIndicator.svelte");
const nudgeFile = join(import.meta.dir, "ChatCompactionNudge.svelte");
const endingFile = join(import.meta.dir, "..", "ChatRunEndingNote.svelte");
const continueFile = join(import.meta.dir, "../../../../../../../packages/svelte/src/components/ContinueStopped.svelte");

describe("Context hygiene & single error card polish (Wave B2)", () => {
  it("renders expandable inline glass-box compaction pill for auto-compact", async () => {
    const state = {
      phase: "done" as const,
      tokensBefore: 24_000,
      tokensAfter: 8_000,
      reason: "auto-compact",
      kept: ["pinned tools", "skills", "facts"],
    };
    expect(compactionPillLabel(state)).toBe(
      "Compacted 24k → 8k · kept pinned tools, skills & facts",
    );
    const html = await renderComponent(indicatorFile, { state });
    expect(html).toContain('data-testid="compaction-glass-pill"');
    expect(html).toContain("Compacted 24k → 8k · kept pinned tools, skills &amp; facts");
    expect(html).toContain('data-testid="compaction-glass-details"');
  }, 15000);

  it("shows pre-turn compaction nudge chip whenever context >= 70% of input budget, with Compact now and Compact & Retry on failed turns", async () => {
    const below = preTurnCompactionNudge(
      { tokensUsed: 18_000, windowTokens: 32_000 },
      { sending: false, compacting: false, turnCount: 4, maxOutputTokens: 4_000 },
    );
    expect(below.show).toBe(false);

    const high = preTurnCompactionNudge(
      { tokensUsed: 20_500, windowTokens: 32_000 },
      { sending: false, compacting: false, turnCount: 4, maxOutputTokens: 4_000 },
    );
    expect(high.show).toBe(true);
    expect(high.inputPct).toBe(73);

    const html = await renderComponent(nudgeFile, {
      nudge: high,
      showCompactRetry: true,
      onCompactNow: () => {},
      onCompactRetry: () => {},
    });
    expect(html).toContain('data-testid="compaction-nudge-chip"');
    expect(html).toContain("Context at 73% of input budget");
    expect(html).toContain("Compact now");
    expect(html).toContain("Compact &amp; Retry");
  }, 15000);

  it("collapses duplicate stacked error cards into one card preserving Already done, Retry, Compact & Retry, and Adjust", async () => {
    // 1. Generic ChatRunEndingNote is suppressed when ContinueStopped is offered for the same error
    const suppressedHtml = await renderComponent(endingFile, {
      outcome: { ending: "failed" as const, terminatedBy: "llm_error", error: "Context length exceeded" },
      continueOffered: "error" as const,
      onRetry: () => {},
      onCompactRetry: () => {},
    });
    expect(suppressedHtml).not.toContain("The run stopped before it could answer");
    expect(suppressedHtml).not.toContain('data-testid="chat-run-ending"');

    // 2. The single ContinueStopped card preserves Already done, Retry, Compact & Retry, and Adjust
    const singleCardHtml = await renderComponent(continueFile, {
      kind: "error" as const,
      stop: {
        reason: "Context length exceeded",
        toolsDone: [{ tool: "file-read", calls: 2 }],
        unfinished: ["Apply final patch"],
        iteration: 5,
      },
      onContinue: () => {},
      onRetry: () => {},
      onCompactRetry: () => {},
    });
    expect(singleCardHtml).toContain("Stopped by an error");
    expect(singleCardHtml).toContain("Already done");
    expect(singleCardHtml).toContain("file-read");
    expect(singleCardHtml).toContain("Retry");
    expect(singleCardHtml).toContain("Compact &amp; Retry");
    expect(singleCardHtml).toContain("Adjust");
    // Only one primary Retry button + one Compact & Retry button
    const retryMatches = singleCardHtml.match(/data-action="retry"/g) ?? [];
    expect(retryMatches).toHaveLength(1);
  }, 15000);
});

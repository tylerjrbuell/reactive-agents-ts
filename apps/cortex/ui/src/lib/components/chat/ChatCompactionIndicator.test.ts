// Run: bun run repo test apps/cortex/ui/src/lib/components/chat/ChatCompactionIndicator.test.ts
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import { hydrateTurn } from "$lib/stores/chat-hydrate.js";
import { COMPACTED_USER_MARKER, compactionRows } from "$lib/chat-compaction.js";

const indicatorFile = join(import.meta.dir, "ChatCompactionIndicator.svelte");
const transcriptFile = join(import.meta.dir, "..", "ChatTranscript.svelte");
const threadFile = join(import.meta.dir, "ChatThread.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "").trim();

describe("ChatCompactionIndicator", () => {
  test("renders nothing when phase is idle", async () => {
    const html = markup(await renderComponent(indicatorFile, { state: { phase: "idle" } }));
    expect(html).toBe("");
  });

  test("renders full-width centered hairline divider while compacting", async () => {
    const html = markup(
      await renderComponent(indicatorFile, {
        state: { phase: "compacting", count: 4 },
      }),
    );
    expect(html).toContain('data-testid="chat-compaction-indicator"');
    expect(html).toContain('data-phase="compacting"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Compacting context (4 items)…");
    expect(html).toContain("rule-left");
    expect(html).toContain("rule-right");
    expect(html).toContain('data-icon="compress"');
    expect(html).not.toContain("compact-sweep");
  });

  test("renders persistent hairline divider with token savings once settled", async () => {
    const html = markup(
      await renderComponent(indicatorFile, {
        state: { phase: "done", tokensBefore: 210_700, tokensAfter: 16_800, count: 4 },
      }),
    );
    expect(html).toContain('data-testid="chat-compaction-indicator"');
    expect(html).toContain('data-phase="done"');
    expect(html).toContain('aria-busy="false"');
    expect(html).toContain("Context compacted · 210.7k → 16.8k tokens");
    expect(html).toContain("rule-left");
    expect(html).toContain("rule-right");
    expect(html).toContain('data-icon="compress"');
  });
});

describe("ChatTranscript inline compaction placement", () => {
  test("renders compaction divider right in front of the last message loading state", async () => {
    const html = markup(
      await renderComponent(transcriptFile, {
        turn: {
          id: 42,
          role: "assistant",
          content: "",
          tokensUsed: 0,
          ts: 1_000,
          streaming: true,
          awaitingModelSince: 1_000,
          provider: "anthropic",
          compaction: { phase: "compacting", count: 2, iteration: 4 },
        },
      }),
    );
    const compactIdx = html.indexOf('data-testid="chat-compaction-indicator"');
    const waitIdx = html.indexOf('data-testid="model-wait"');
    expect(compactIdx).toBeGreaterThan(-1);
    expect(waitIdx).toBeGreaterThan(-1);
    expect(compactIdx).toBeLessThan(waitIdx);
  });

  test("renders compaction divider in front of Thinking indicator when awaitingModelSince is absent", async () => {
    const html = markup(
      await renderComponent(transcriptFile, {
        turn: {
          id: 43,
          role: "assistant",
          content: "",
          tokensUsed: 0,
          ts: 1_000,
          streaming: true,
          compaction: { phase: "compacting" },
        },
      }),
    );
    const compactIdx = html.indexOf('data-testid="chat-compaction-indicator"');
    const thinkingIdx = html.indexOf('data-testid="turn-thinking"');
    expect(compactIdx).toBeGreaterThan(-1);
    expect(thinkingIdx).toBeGreaterThan(-1);
    expect(compactIdx).toBeLessThan(thinkingIdx);
  });

  test("splits pre- and post-compaction segments around compaction.iteration inline", async () => {
    const html = markup(
      await renderComponent(transcriptFile, {
        turn: {
          id: 44,
          role: "assistant",
          content: "Final synthesized answer.",
          tokensUsed: 120,
          ts: 1_000,
          streaming: false,
          reasoningSteps: [
            { iteration: 1, maxIterations: 10, narration: "Pre-compaction exploration." },
            { iteration: 3, maxIterations: 10, narration: "Post-compaction follow-up." },
          ],
          toolCalls: [
            { id: "c1", name: "web-search", status: "done", iteration: 1 },
            { id: "c2", name: "file-read", status: "done", iteration: 3 },
          ],
          compaction: { phase: "done", tokensBefore: 210_700, tokensAfter: 16_800, iteration: 3 },
        },
      }),
    );
    const preIdx = html.indexOf("Pre-compaction exploration.");
    const compactIdx = html.indexOf('data-testid="chat-compaction-indicator"');
    const postIdx = html.indexOf("Post-compaction follow-up.");
    const answerIdx = html.indexOf("Final synthesized answer.");
    expect(preIdx).toBeGreaterThan(-1);
    expect(compactIdx).toBeGreaterThan(preIdx);
    expect(postIdx).toBeGreaterThan(compactIdx);
    expect(answerIdx).toBeGreaterThan(postIdx);
    expect(html).toContain("Context compacted · 210.7k → 16.8k tokens");
  });

  test("hydrateTurn restores persisted compaction metadata as settled done state", () => {
    const hydrated = hydrateTurn({
      id: 50,
      role: "assistant",
      content: "Done.",
      tokensUsed: 100,
      ts: 2_000,
      trace: {
        reasoningSteps: [],
        toolCalls: [],
        compaction: { tokensBefore: 98_400, tokensAfter: 12_100, count: 5, iteration: 4, reason: "overflow" },
      },
    });
    expect(hydrated.compaction).toEqual({
      phase: "done",
      tokensBefore: 98_400,
      tokensAfter: 12_100,
      count: 5,
      iteration: 4,
      reason: "overflow",
    });
  });
});

describe("ChatThread manual compaction inline placement", () => {
  const noop = () => {};
  const baseProps = (turns: unknown[], extra: Record<string, unknown> = {}) => ({
    sessionId: "s-thread",
    turns,
    sending: false,
    compaction: compactionRows(turns as readonly { role: string; content: string }[]),
    busy: false,
    compacting: false,
    entering: false,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    planHidden: false,
    lastAssistantId: undefined,
    starters: [],
    onStarter: noop,
    onSaveSummary: noop,
    onCopy: noop,
    strategyLabel: (id: string) => id,
    onEdit: noop,
    onRewind: noop,
    onRerun: noop,
    onTrace: noop,
    onFork: noop,
    ...extra,
  });

  test("renders persisted hairline divider with token savings on COMPACTED_USER_MARKER row", async () => {
    const turns = [
      {
        id: 1,
        role: "user",
        content: COMPACTED_USER_MARKER,
        tokensUsed: 0,
        ts: 100,
        compaction: { phase: "done", tokensBefore: 210_700, tokensAfter: 16_800, count: 6 },
      },
      { id: 2, role: "assistant", content: "## Goal\nShip it.", tokensUsed: 50, ts: 101 },
      { id: 3, role: "user", content: "Next step?", tokensUsed: 0, ts: 200 },
    ];
    const html = markup(await renderComponent(threadFile, baseProps(turns)));
    const compactIdx = html.indexOf('data-testid="chat-compaction-indicator"');
    const summaryIdx = html.indexOf("View the summary the agent carries forward");
    const nextIdx = html.indexOf("Next step?");
    expect(compactIdx).toBeGreaterThan(-1);
    expect(html).toContain("Context compacted · 210.7k → 16.8k tokens");
    expect(summaryIdx).toBeGreaterThan(compactIdx);
    expect(nextIdx).toBeGreaterThan(summaryIdx);
  });

  test("positions active compacting divider inline before the kept tail exchanges", async () => {
    const turns = [
      { id: 1, role: "user", content: "Old question 1", tokensUsed: 0, ts: 1 },
      { id: 2, role: "user", content: "Old question 2", tokensUsed: 0, ts: 2 },
      { id: 3, role: "user", content: "Kept question 3", tokensUsed: 0, ts: 3 },
      { id: 4, role: "user", content: "Kept question 4", tokensUsed: 0, ts: 4 },
    ];
    const html = markup(await renderComponent(threadFile, baseProps(turns, { compacting: true })));
    const oldIdx = html.indexOf("Old question 2");
    const compactIdx = html.indexOf('data-testid="chat-compaction-indicator"');
    const keptIdx = html.indexOf("Kept question 3");
    expect(oldIdx).toBeGreaterThan(-1);
    expect(compactIdx).toBeGreaterThan(oldIdx);
    expect(keptIdx).toBeGreaterThan(compactIdx);
    expect(html).toContain('data-phase="compacting"');
  });
});

// Run: bun run repo test apps/cortex/ui/src/lib/components/chat/ChatCompactionIndicator.test.ts
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";

const indicatorFile = join(import.meta.dir, "ChatCompactionIndicator.svelte");
const transcriptFile = join(import.meta.dir, "..", "ChatTranscript.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "").trim();

describe("ChatCompactionIndicator", () => {
  test("renders nothing when phase is idle", async () => {
    const html = markup(await renderComponent(indicatorFile, { state: { phase: "idle" } }));
    expect(html).toBe("");
  });

  test("renders animated compacting indicator while compacting", async () => {
    const html = markup(
      await renderComponent(indicatorFile, {
        state: { phase: "compacting", count: 4 },
      }),
    );
    expect(html).toContain('data-testid="chat-compaction-indicator"');
    expect(html).toContain('data-phase="compacting"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Compacting context (4 items)…");
    expect(html).toContain("compact-sweep");
  });

  test("renders settled indicator once compaction finishes", async () => {
    const html = markup(
      await renderComponent(indicatorFile, {
        state: { phase: "done", count: 4 },
      }),
    );
    expect(html).toContain('data-testid="chat-compaction-indicator"');
    expect(html).toContain('data-phase="done"');
    expect(html).toContain('aria-busy="false"');
    expect(html).toContain("Context compacted · 4 items archived");
    expect(html).not.toContain("compact-sweep");
  });
});

describe("ChatTranscript inline compaction placement", () => {
  test("renders compaction animation right in front of the last message loading state", async () => {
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

  test("renders compaction indicator in front of Thinking indicator when awaitingModelSince is absent", async () => {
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

  test("transitions cleanly to settled indicator ahead of streamed answer text", async () => {
    const html = markup(
      await renderComponent(transcriptFile, {
        turn: {
          id: 44,
          role: "assistant",
          content: "",
          liveText: "Continuing with the compacted context.",
          tokensUsed: 12,
          ts: 1_000,
          streaming: true,
          compaction: { phase: "done", count: 2 },
        },
      }),
    );
    const compactIdx = html.indexOf('data-testid="chat-compaction-indicator"');
    const textIdx = html.indexOf("Continuing with the compacted context.");
    expect(compactIdx).toBeGreaterThan(-1);
    expect(html).toContain('data-phase="done"');
    expect(textIdx).toBeGreaterThan(compactIdx);
  });
});

import { describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { readable } from "svelte/store";
import { renderComponent } from "../kit/test-render.js";

mock.module("$app/environment", () => ({ browser: false, dev: false, building: false, version: "test" }));
mock.module("$lib/stores/voice.js", () => ({
  voice: () => ({
    readerState: readable({ sourceId: null, status: "idle" }),
    toggleRead: () => {},
  }),
}));

const threadFile = join(import.meta.dir, "ChatThread.svelte");
const text = (html: string): string =>
  html.replace(/<!--[^]*?-->/g, "").replace(/<style[^]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const baseProps = {
  sessionId: "sess-1",
  sending: false,
  compaction: { markers: new Set<number>(), summaries: new Set<number>() },
  busy: false,
  entering: false,
  provider: "test",
  model: "demo-model",
  planHidden: false,
  lastAssistantId: 2,
  starters: [],
  onStarter: () => {},
  onSaveSummary: () => {},
  onCopy: () => {},
  strategyLabel: (id: string) => id,
  onEdit: () => {},
  onRewind: () => {},
  onRerun: () => {},
  onTrace: () => {},
  onFork: () => {},
};

describe("ChatThread branch_head rewind divider", () => {
  test("renders nothing on a linear chat transcript", async () => {
    const html = await renderComponent(threadFile, {
      ...baseProps,
      turns: [
        { id: 1, role: "user", content: "First question", tokensUsed: 5, ts: 1_000 },
        { id: 2, role: "assistant", content: "First answer", tokensUsed: 10, ts: 1_100 },
      ],
    });
    expect(html).not.toContain('data-testid="branch-head-rewind-divider"');
    expect(text(html)).not.toContain("Rewound to here");
  });

  test("renders subtle inline Rewound to here divider after a surviving rewound turn", async () => {
    const html = await renderComponent(threadFile, {
      ...baseProps,
      lastAssistantId: 4,
      turns: [
        { id: 1, role: "user", content: "First question", tokensUsed: 5, ts: 1_000 },
        { id: 2, role: "assistant", content: "First answer", tokensUsed: 10, ts: 1_100, rewoundHere: true },
        { id: 3, role: "user", content: "New branch question", tokensUsed: 6, ts: 2_000 },
        { id: 4, role: "assistant", content: "New branch answer", tokensUsed: 12, ts: 2_100 },
      ],
    });
    expect(html).toContain('data-testid="branch-head-rewind-divider"');
    expect(text(html)).toContain("Rewound to here");
    const firstAnswerIdx = html.indexOf("First answer");
    const dividerIdx = html.indexOf('data-testid="branch-head-rewind-divider"');
    const newBranchIdx = html.indexOf("New branch question");
    expect(firstAnswerIdx).toBeGreaterThan(-1);
    expect(dividerIdx).toBeGreaterThan(firstAnswerIdx);
    expect(newBranchIdx).toBeGreaterThan(dividerIdx);
  });
});

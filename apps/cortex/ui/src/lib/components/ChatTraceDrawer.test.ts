/** Server-render of the chat inspector: the run view's "Why it ended" card sits at the top of the turn's Context tab. */
import { describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "./kit/test-render.js";

// SvelteKit-only module a deep import (MarkdownRich) reads; there is no kit runtime under `bun test`.
mock.module("$app/environment", () => ({ browser: false, dev: false, building: false, version: "test" }));

const file = join(import.meta.dir, "ChatTraceDrawer.svelte");
const turn = (over: Record<string, unknown>) => ({ id: 2, role: "assistant", content: "done", ts: 1, tokensUsed: 5, toolCalls: [], runId: "01RUN", ...over });
const base = { onClose: () => {}, onWidth: () => {}, width: 448, turns: [], sessionId: "s1" };

describe("ChatTraceDrawer cause card", () => {
  test("a settled turn with a run id shows the same card the run view has, with the run-view pointer", async () => {
    const html = await renderComponent(file, { ...base, turn: turn({}) });
    expect(html).toContain('data-testid="chat-run-cause"');
    expect(html).toContain('data-testid="run-cause-card"');
    expect(html).toContain("Why it ended");
    expect(html).toContain("/run/01RUN");
    expect(html).toContain("Decisions, Safety and Judgments");
  });

  test("a failed turn opens the card by default", async () => {
    const html = await renderComponent(file, { ...base, turn: turn({ runFailed: { ending: "failed", terminatedBy: "max_iterations", error: "max_iterations" } }) });
    expect(html).toMatch(/aria-expanded="true"[^>]*aria-controls/);
  });

  test("a streaming turn is not diagnosed yet; a turn without a run id has no card", async () => {
    const live = await renderComponent(file, { ...base, turn: turn({ streaming: true }) });
    expect(live).not.toContain('data-testid="run-cause-card"');
    const untraced = await renderComponent(file, { ...base, turn: turn({ runId: undefined }) });
    expect(untraced).not.toContain('data-testid="chat-run-cause"');
  });
});

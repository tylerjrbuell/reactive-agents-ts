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

describe("ChatTraceDrawer receipt section", () => {
  // Seen live 2026-12-03: the section was rendered once per trace state (trace drawn / no trace
  // drawn), so the card was destroyed and built again when the trace file loaded a moment after
  // the turn ended. The new one had no receipt yet: it read "Loading the receipt…" and asked the
  // route a third time. One render site keeps one section across every trace state.
  test("the Receipt tab renders the receipt section at one site, kept mounted once opened", async () => {
    const source = await Bun.file(file).text();
    expect(source.match(/<ChatTurnReceipt\b/g)?.length).toBe(1);
    expect(source).toContain("receiptOpened");
  });

  test("the section is drawn while the trace is not: a turn with no trace still has its receipt section", async () => {
    const html = await renderComponent(file, { ...base, initialTab: "receipt", turn: turn({ runId: undefined }) });
    expect(html).toContain('data-testid="chat-turn-receipt"');
  });
});

describe("ChatTraceDrawer inspector tablist responsive layout & overflow affordances", () => {
  test("renders all six tabs including Tool Surface, Receipt, and Ledger inside the overflow-aware tablist", async () => {
    const html = await renderComponent(file, { ...base, width: 360, turn: turn({}) });
    expect(html).toContain('data-testid="inspector-tablist-wrap"');
    expect(html).toContain('data-testid="inspector-tablist"');
    for (const id of ["context", "steps", "trace", "surface", "receipt", "ledger"]) {
      expect(html).toContain(`data-testid="chat-trace-tab-${id}"`);
    }
    expect(html).toContain("Tool Surface");
    expect(html).toContain("Receipt");
    expect(html).toContain("Ledger");
    expect(html).toContain("overflow-x-hidden");
  });

  test("tightens tab padding below 1360px and wires left/right scroll affordance buttons", async () => {
    const source = await Bun.file(file).text();
    expect(source).toContain("@media (max-width: 1360px)");
    expect(source).toContain('data-testid="inspector-tabs-scroll-left"');
    expect(source).toContain('data-testid="inspector-tabs-scroll-right"');
    expect(source).toContain("syncTabScroll");
    expect(source).toContain("scrollIntoView");
  });

  test("Context tab passes turn.context.tokensUsed as Turn 0 prompt fallback to ContextWindowPanel", async () => {
    const html = await renderComponent(file, {
      ...base,
      initialTab: "context",
      turn: turn({ context: { tokensUsed: 4395, windowTokens: 128000, utilizationPct: 3 } }),
    });
    expect(html).toContain('data-testid="turn-zero-prompt-badge"');
    expect(html).toContain("Turn 0 prompt: 4,395 tok");
  });
});

describe("ChatTraceDrawer default turn selection (QA17)", () => {
  const userTurn = (id: number) => ({ id, role: "user", content: `q${id}`, ts: id, tokensUsed: 2 });
  const assistantTurn = (id: number, runId: string) =>
    turn({ id, role: "assistant", content: `a${id}`, ts: id * 1000, tokensUsed: id * 10, runId });

  test("defaults to the latest assistant turn when opened without an explicit turn prop", async () => {
    const turns = [
      userTurn(1),
      assistantTurn(2, "01RUN_OLD"),
      userTurn(3),
      assistantTurn(4, "01RUN_LATEST"),
    ];
    const html = await renderComponent(file, { ...base, turn: undefined, turns, initialTab: "context" });
    expect(html).toContain("/run/01RUN_LATEST");
    expect(html).not.toContain("/run/01RUN_OLD");
  });

  test("preserves an explicit earlier turn when passed (e.g. from a receipt pill)", async () => {
    const turns = [
      userTurn(1),
      assistantTurn(2, "01RUN_OLD"),
      userTurn(3),
      assistantTurn(4, "01RUN_LATEST"),
    ];
    const html = await renderComponent(file, { ...base, turn: turns[1], turns, initialTab: "context" });
    expect(html).toContain("/run/01RUN_OLD");
    expect(html).not.toContain("/run/01RUN_LATEST");
  });

  test("falls back cleanly when turn is undefined and no assistant turn exists", async () => {
    const turns = [userTurn(1)];
    const html = await renderComponent(file, { ...base, turn: undefined, turns, initialTab: "context" });
    expect(html).not.toContain('data-testid="chat-run-cause"');
    expect(html).toContain('data-testid="chat-trace-drawer"');
  });

  test("ChatPanel clears stale traceTurnId when opening from header Context tab while preserving explicit onTrace turnId", async () => {
    const panelSource = await Bun.file(join(import.meta.dir, "ChatPanel.svelte")).text();
    expect(panelSource).toMatch(/onOpenContext=\{\(\) => \{\s*traceTurnId = null;\s*setTraceOpen\(true, "context"\);\s*\}\}/);
    expect(panelSource).toContain('onTrace={(id, tab) => { traceTurnId = id; setTraceOpen(true, tab ?? "steps"); }}');
  });
});

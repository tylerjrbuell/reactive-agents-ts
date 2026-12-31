/** Server-render of the Context tab's window block, the breakdown, and the inspector section. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { TraceEvent } from "@reactive-agents/trace";
import { render } from "svelte/server";
import { renderComponent } from "../kit/test-render.js";
import { buildCallInspections, type TracedEvent } from "../../llm-call-inspection.js";
import { attributeContext } from "../../context-attribution.js";
import type { TimelineGroup } from "../../stores/timeline-store.js";
import type { TimelineRow } from "../../stores/timeline-filter.js";

const dir = import.meta.dir;
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const text = (tokens: number): string => "x".repeat(tokens * 4);

const row = (seq: number, iteration: number, fields: Record<string, unknown>): TimelineRow => {
  const trace = { runId: "r", timestamp: seq, iter: iteration, seq, ...fields } as unknown as TraceEvent;
  return { id: `r${seq}`, seq, ts: seq, iteration, category: "llm", kind: trace.kind, title: "", trace };
};
const group = (rows: TimelineRow[]): TimelineGroup[] => [{ iteration: 1, rows }];

const rows = [
  row(1, 1, { kind: "llm-exchange", model: "m1", systemPrompt: text(100), messages: [{ role: "tool", content: text(3000) }], response: { content: "ok", tokensIn: 3100 } }),
  row(2, 2, { kind: "llm-exchange", model: "m1", systemPrompt: text(100), messages: [{ role: "tool", content: text(3000) }], response: { content: "ok", tokensIn: 3300 } }),
];

describe("ContextWindowPanel", () => {
  const file = join(dir, "ContextWindowPanel.svelte");

  test("shows the donut for the latest call, the chart, the estimated badge and a table fallback", async () => {
    const html = markup(await renderComponent(file, { timeline: group(rows), window: 4000, onInspect: () => {} }));
    expect(html).toContain('data-testid="context-window-panel"');
    expect(html).toContain("data-ra-context-chart");
    expect(html).toContain("Call 2, iteration 2");
    expect(html).toContain("estimated");
    expect(html).toContain("Show as a table");
    expect(html).toContain("Tool results");
    expect(html).toContain("not recorded");
  });

  test("names pressure at 83% of the window and offers Inspect call", async () => {
    const html = markup(await renderComponent(file, { timeline: group(rows), window: 4000, onInspect: () => {} }));
    expect(html).toContain("data-ra-context-findings");
    expect(html).toContain("83%");
    expect(html).toContain("tool results");
    expect(html).toContain("Inspect call");
  });

  test("no window: absolute tokens, no pressure finding, no NaN", async () => {
    const html = markup(await renderComponent(file, { timeline: group(rows), onInspect: () => {} }));
    expect(html).toContain("window size unknown");
    expect(html).not.toContain("of the context window");
    expect(html).not.toContain("NaN");
  });

  test("empty run, live run and loading have their own words", async () => {
    expect(markup(await renderComponent(file, { timeline: [], onInspect: () => {} }))).toContain("recorded no model calls");
    expect(markup(await renderComponent(file, { timeline: [], live: true, onInspect: () => {} }))).toContain("fills in as the run calls the model");
    expect(markup(await renderComponent(file, { timeline: [], loading: true, onInspect: () => {} }))).toContain("Loading the run");
  });

  test("surfaces compact Turn 0 prompt badge from iteration-0 inputTokens alongside the headline iteration metric", async () => {
    const iterZeroRows = [
      row(1, 0, { kind: "llm-exchange", model: "m1", systemPrompt: text(200), messages: [{ role: "user", content: text(100) }], response: { content: "ok", tokensIn: 4395 } }),
      row(2, 1, { kind: "llm-exchange", model: "m1", systemPrompt: text(200), messages: [{ role: "tool", content: text(1000) }], response: { content: "ok", tokensIn: 5620 } }),
    ];
    const html = markup(await renderComponent(file, { timeline: group(iterZeroRows), window: 128000, onInspect: () => {} }));
    expect(html).toContain("Call 2, iteration 1");
    expect(html).toContain('data-testid="turn-zero-prompt-badge"');
    expect(html).toContain("Turn 0 prompt: 4,395 tok");
  });

  test("falls back to turnZeroPromptTokens when trace has no iteration-0 inputTokens and omits badge when neither is present", async () => {
    const withFallback = markup(
      await renderComponent(file, { timeline: group(rows), window: 4000, turnZeroPromptTokens: 4395, onInspect: () => {} }),
    );
    expect(withFallback).toContain('data-testid="turn-zero-prompt-badge"');
    expect(withFallback).toContain("Turn 0 prompt: 4,395 tok");

    const withoutEither = markup(
      await renderComponent(file, { timeline: group(rows), window: 4000, onInspect: () => {} }),
    );
    expect(withoutEither).not.toContain('data-testid="turn-zero-prompt-badge"');
  });
});

/** The call breakdown is the package's `ContextAttribution`; these pin it over Cortex's trace-shape adapter. */
describe("ContextAttribution over a traced call", () => {
  const file = join(dir, "../llm-call/ContextSection.svelte");
  const events: TracedEvent[] = [{ seq: 1, iteration: 1, event: { runId: "r", timestamp: 1, iter: 1, seq: 1, kind: "llm-exchange", systemPrompt: text(10) } as unknown as TraceEvent }];

  test("a call with no text says so instead of drawing an empty ring", async () => {
    const [c] = buildCallInspections([{ seq: 1, iteration: 1, event: { runId: "r", timestamp: 1, iter: 1, seq: 1, kind: "llm-exchange" } as unknown as TraceEvent }]);
    const html = markup(await renderComponent(file, { call: c, diff: null }));
    expect(html).toContain("data-ra-empty");
    expect(html).not.toContain("<circle");
  });

  test("has an accessible text alternative and a recorded badge when the source is recorded", async () => {
    const [c] = buildCallInspections(events);
    const est = markup(await renderComponent(file, { call: c, diff: null, window: 100 }));
    expect(est).toContain('role="img"');
    expect(est).toContain("aria-label=\"10 tokens (estimated)");
    const { ContextAttribution } = await import("@reactive-agents/svelte/components");
    const rec = markup(render(ContextAttribution, { props: { attribution: attributeContext(c!, 100, () => [{ id: "system", tokens: 10 }]) } }).body);
    expect(rec).toContain("recorded");
    expect(rec).not.toContain(">estimated<");
  });
});

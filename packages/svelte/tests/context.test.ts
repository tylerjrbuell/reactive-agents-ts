/** Rendered-component pins for the context blocks: gauge, chart, attribution list and findings (SSR under bun, no DOM). */
import { describe, expect, test } from "bun:test";
import { attributeContext, contextFindings, contextTimeline, type ContextCall } from "@reactive-agents/ui-core";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerSvelteLoader, renderToHtml } from "./render.js";

registerSvelteLoader();
const { ContextGauge, ContextChart, ContextAttribution, ContextFindings, CONTEXT_SERIES_VAR } = await import("../src/components/index.js");

const clean = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const text = (tokens: number): string => "x".repeat(tokens * 4);
const call = (id: number, fields: Partial<ContextCall> = {}): ContextCall => ({ id, position: id, iteration: id, lane: "main", ...fields });
const calls = [
  call(1, { systemPrompt: text(100), messages: [{ role: "tool", content: text(3000) }], tokensIn: 3100 }),
  call(2, { systemPrompt: text(100), messages: [{ role: "tool", content: text(3000) }], tokensIn: 3300 }),
];

describe("ContextGauge", () => {
  test("reads the latest ContextPressure event: percent, meter value, tokens and what is free", () => {
    const html = clean(renderToHtml(ContextGauge, { events: [{ type: "ContextPressure", payload: { utilizationPct: 91, level: "critical", tokensUsed: 9100, tokensAvailable: 900 } }] }));
    expect(html).toContain('data-ra-context-gauge');
    expect(html).toContain("91%");
    expect(html).toContain('role="meter"');
    expect(html).toContain('aria-valuenow="91"');
    expect(html).toContain('data-tone="bad"');
    expect(html).toContain("9,100 tokens");
    expect(html).toContain("900 available");
    expect(html).toContain("Context window");
  });

  test("without a reading it says so; with only iteration progress it is labelled as progress, not as a window", () => {
    expect(clean(renderToHtml(ContextGauge, { events: [] }))).toContain("No context pressure reported yet");
    const html = clean(renderToHtml(ContextGauge, { events: [{ type: "ReasoningIterationProgress", payload: { iteration: 3, maxIterations: 10 } }] }));
    expect(html).toContain("Iteration progress");
    expect(html).toContain("Iteration 3 of 10");
    expect(html).toContain("shown as iteration progress");
  });

  test("labels reword every string a host may translate", () => {
    const html = clean(renderToHtml(ContextGauge, { events: [], labels: { gaugeEmpty: "Aucune pression." } }));
    expect(html).toContain("Aucune pression.");
  });
});

describe("ContextChart", () => {
  const timeline = contextTimeline(calls, 4000);
  const render = (props: Record<string, unknown> = {}): string => clean(renderToHtml(ContextChart, { timeline, ...props } as never));

  test("one keyboard-reachable bar per main call, each named by iteration, tokens and largest section", () => {
    const html = render({ selectedId: 2 });
    expect(html.match(/data-ra-bar/g)?.length).toBe(2);
    expect(html).toContain('role="button"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="Iteration 2: 3.3k tokens, largest tool results"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-selected="true"');
  });

  test("not colour alone: slice titles, a named legend, a text summary and a caption for the picked bar", () => {
    const html = render({ selectedId: 2 });
    expect(html).toContain("<title>Tool results: 3.0k tokens</title>");
    expect(html).toContain('data-ra-chart-legend');
    expect(html).toContain("System prompt");
    expect(html).toContain("Context size for 2 model calls against a 4.0k token window. Peak 3.3k tokens at iteration 2.");
    expect(html).toContain("Iteration 2: 3.3k tokens, 83% of the window. Largest: tool results (97%)");
    expect(html).toMatch(/aria-describedby="([^"]+)-summary"/);
  });

  test("slices are painted with the --ra-ctx series tokens", () => {
    const html = render();
    expect(html).toContain(`fill="var(${CONTEXT_SERIES_VAR.toolResults})"`);
    expect(html).toContain("var(--ra-ctx-system)");
  });

  test("draws the window line and says the size when known; without a window it says absolute tokens", () => {
    expect(render()).toContain("data-ra-window-line");
    expect(render()).toContain("dashed line: 4.0k token window");
    const none = clean(renderToHtml(ContextChart, { timeline: contextTimeline(calls) }));
    expect(none).not.toContain("data-ra-window-line");
    expect(none).toContain("window size unknown: absolute tokens");
  });

  test("legend off draws none; an empty timeline draws no bars and does not throw", () => {
    expect(render({ legend: false })).not.toContain("data-ra-chart-legend");
    const html = clean(renderToHtml(ContextChart, { timeline: contextTimeline([]) }));
    expect(html).not.toContain("data-ra-bar");
    expect(html).not.toContain("NaN");
  });
});

describe("ContextAttribution", () => {
  const render = (attribution = attributeContext(calls[0]!, 4000), props: Record<string, unknown> = {}): string => clean(renderToHtml(ContextAttribution, { attribution, ...props } as never));

  test("a donut with a text alternative, a legend row per section and a table fallback", () => {
    const html = render();
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="3.1k tokens (estimated)');
    expect(html).toContain("<circle");
    expect(html).toContain("Show as a table");
    expect(html).toContain("<caption");
    expect(html).toContain("Tool results");
    expect(html).toContain("not recorded");
    expect(html).toContain('data-basis="estimated"');
  });

  test("the badge follows the provenance: recorded, partly estimated, estimated", () => {
    expect(render()).toMatch(/data-ra-basis[^>]*>estimated</);
    const rec = render(attributeContext({ ...calls[0]!, recordedSections: [{ id: "system", tokens: 10 }] }));
    expect(rec).toMatch(/data-ra-basis[^>]*>recorded</);
    const mixed = render(attributeContext({ ...calls[0]!, recordedSections: [{ id: "system", tokens: 10 }, { id: "history", tokens: 5, source: "estimated" }] }));
    expect(mixed).toMatch(/data-ra-basis[^>]*>partly estimated</);
    expect(mixed).toContain("~5");
  });

  test("a call with no text says so instead of drawing an empty ring", () => {
    const html = render(attributeContext(call(1)));
    expect(html).toContain("data-ra-empty");
    expect(html).not.toContain("<circle");
  });

  test("provider-reported input, cache and window source are named", () => {
    const html = render(attributeContext({ ...calls[0]!, cacheReadTokensIn: 1000, recordedWindow: { tokens: 4000, source: "provider" } }));
    expect(html).toContain("Provider reported 3,100 input tokens");
    expect(html).toContain("1,000 cached (32%)");
    expect(html).toContain("Window as sent to the provider");
  });

  test("ranked puts the largest section first and keeps empty rows last", () => {
    const order = (html: string): string[] => [...html.matchAll(/<li data-section="(\w+)"/g)].map((m) => m[1] ?? "");
    expect(order(render())[0]).toBe("system");
    const ranked = order(render(undefined, { ranked: true }));
    expect(ranked[0]).toBe("toolResults");
    expect(ranked.indexOf("system")).toBe(1);
    expect(ranked.at(-1)).not.toBe("toolResults");
  });

  test("donut text renders at 11px or more, and its class is not Tailwind's `ring` utility", () => {
    const src = readFileSync(join(import.meta.dir, "../src/components/ContextAttribution.svelte"), "utf8");
    const num = (re: RegExp): number => Number(re.exec(src)?.[1]);
    const scale = num(/\.donut \{ width: (\d+)px/) / num(/viewBox="0 0 (\d+) /);
    for (const cls of ["big", "small"]) expect(num(new RegExp(`\\.${cls} \\{[^}]*font-size: ([\\d.]+)px`)) * scale).toBeGreaterThanOrEqual(11);
    expect(src).not.toMatch(/<svg class="ring"/);
  });
});

describe("ContextFindings", () => {
  const finding = (n: number) => ({ id: `f${n}`, rule: "duplicate-result" as const, severity: "warn" as const, callId: n, iteration: n, message: `finding number ${n}` });
  const render = (n: number, props: Record<string, unknown> = {}): string =>
    clean(renderToHtml(ContextFindings, { findings: Array.from({ length: n }, (_, i) => finding(i + 1)), onInspect: () => {}, ...props } as never));

  test("65 findings render 5 and a 'Show all 65' control", () => {
    const html = render(65);
    expect(html.match(/data-rule="duplicate-result"/g)?.length).toBe(5);
    expect(html).toContain("Show all 65 findings");
    expect(html).toContain("finding number 5<");
    expect(html).not.toContain("finding number 6<");
  });

  test("5 or fewer show all with no disclosure; the limit is a prop", () => {
    expect(render(5)).not.toContain("Show all");
    expect(render(5, { limit: 2 }).match(/data-rule=/g)?.length).toBe(2);
  });

  test("severity is a word, and a real run's findings carry it with the Inspect action", () => {
    const real = contextFindings([call(1, { systemPrompt: text(900) })], 1000);
    const html = clean(renderToHtml(ContextFindings, { findings: real, onInspect: () => {} }));
    expect(html).toContain("Warning");
    expect(html).toContain("90%");
    expect(html).toContain("Inspect call");
    expect(clean(renderToHtml(ContextFindings, { findings: real }))).not.toContain("Inspect call");
  });

  test("no findings draws nothing", () => {
    expect(render(0).trim()).toBe("");
  });
});

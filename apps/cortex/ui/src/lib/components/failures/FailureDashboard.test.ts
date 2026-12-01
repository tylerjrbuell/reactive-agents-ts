/** Server-render of the failure dashboard: populated, filtered, clean, empty and partial states. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import type { FailureQuery, FailureView } from "../../failures.js";

const file = join(import.meta.dir, "FailureDashboard.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const split = { harness: 1, model: 0, environment: 1, unattributed: 0 };

const base = (over: Partial<FailureView> = {}): FailureView => ({
  window: "7d",
  filter: {},
  sample: { considered: 3, analysed: 3, skipped: 0, partial: false, capped: false, limit: 300 },
  report: {
    totals: { runs: 3, ok: 1, failed: 1, flagged: 1, interrupted: 0, unclear: 0, problems: 2, rate: 2 / 3 },
    verdicts: split,
    causes: [{ cause: "tool-failure", headline: "Tool calls kept failing", count: 1, share: 0.5, verdicts: { harness: 0, model: 0, environment: 1, unattributed: 0 } }],
    dimensions: [
      { id: "model", label: "Model", more: 0, buckets: [{ key: "qwen3:4b", runs: 2, problems: 2, failed: 1, flagged: 1, rate: 1, verdicts: split, topCause: { cause: "tool-failure", headline: "Tool calls kept failing", count: 1 } }] },
      { id: "provider", label: "Provider", more: 0, buckets: [{ key: "ollama", runs: 3, problems: 2, failed: 1, flagged: 1, rate: 2 / 3, verdicts: split }] },
      { id: "strategy", label: "Strategy", more: 0, buckets: [{ key: "reactive", runs: 3, problems: 2, failed: 1, flagged: 1, rate: 2 / 3, verdicts: split }] },
    ],
    tools: [{ tool: "notion/notion-create-pages", calls: 2, failures: 2, failureRate: 1, runsAffected: 1, topError: "MCP tool notion-create-pages failed: Input validation error" }],
    trend: [{ day: "2026-11-30", runs: 3, problems: 2, harness: 1, model: 0, environment: 1 }],
  },
  runs: [
    { runId: "FAIL1", startedAt: 1796095769892, model: "qwen3:4b", provider: "ollama", strategy: "reactive", cause: "tool-failure", headline: "Tool calls kept failing", verdict: "environment", outcome: "failed", toolFailures: 3 },
    { runId: "01M8QTCZ80WW9NVSETNA2QCXP3", startedAt: 1796095769000, model: "qwen3:4b", provider: "ollama", strategy: "reactive", cause: "none", headline: "Completed", verdict: "not-failed", outcome: "ok", toolFailures: 2 },
  ],
  matched: 3,
  generatedAt: 0,
  ...over,
});
const q = (over: Partial<FailureQuery> = {}): FailureQuery => ({ window: "7d", filter: {}, ...over });

describe("FailureDashboard", () => {
  test("shows the totals, the verdict split, causes, every dimension, the tool table, the trend and the runs", async () => {
    const html = markup(await renderComponent(file, { view: base(), query: q() }));
    for (const id of ["failure-tiles", "verdict-bar", "failure-trend", "tool-failures", "failure-runs"]) expect(html).toContain(`data-testid="${id}"`);
    expect(html).toContain("Tool calls kept failing");
    expect(html).toContain("qwen3:4b");
    expect(html).toContain("ollama");
    expect(html).toContain("reactive");
    expect(html).toContain("notion/notion-create-pages");
    expect(html).toContain("Input validation error");
    expect(html).toContain("Based on 3 traces in the last 7 days, 3 analysed as runs.");
  });

  test("every bucket, cause, tool and verdict is a link that filters the dashboard; each run opens its page", async () => {
    const html = markup(await renderComponent(file, { view: base(), query: q({ window: "30d" }) }));
    expect(html).toContain('href="/runs/failures?window=30d&amp;model=qwen3%3A4b"');
    expect(html).toContain('href="/runs/failures?window=30d&amp;provider=ollama"');
    expect(html).toContain('href="/runs/failures?window=30d&amp;strategy=reactive"');
    expect(html).toContain('href="/runs/failures?window=30d&amp;cause=tool-failure"');
    expect(html).toContain('href="/runs/failures?window=30d&amp;tool=notion%2Fnotion-create-pages"');
    expect(html).toContain('href="/runs/failures?window=30d&amp;verdict=harness"');
    expect(html).toContain('href="/run/FAIL1"');
    expect(html).toContain('href="/run/01M8QTCZ80WW9NVSETNA2QCXP3"');
  });

  test("an active filter shows as a removable chip and its link clears it", async () => {
    const html = markup(await renderComponent(file, { view: base({ filter: { model: "qwen3:4b" } }), query: q({ filter: { model: "qwen3:4b" } }) }));
    expect(html).toContain("model: qwen3:4b");
    expect(html).toContain('aria-label="Remove filter model: qwen3:4b"');
    expect(html).toContain("Clear all");
    // The active bucket's own link clears the filter.
    expect(html).toContain('href="/runs/failures"');
  });

  test("a clean window says nothing failed", async () => {
    const clean = base({
      report: { ...base().report, totals: { runs: 4, ok: 4, failed: 0, flagged: 0, interrupted: 0, unclear: 0, problems: 0, rate: 0 }, verdicts: { harness: 0, model: 0, environment: 0, unattributed: 0 }, causes: [], tools: [], dimensions: [] },
      runs: [],
      matched: 4,
    });
    const html = markup(await renderComponent(file, { view: clean, query: q() }));
    expect(html).toContain("Nothing failed in this window");
    expect(html).toContain("No failed or doubted runs to attribute.");
  });

  test("no runs at all is an empty state, with a filter-specific line when filtered", async () => {
    const none = base({
      sample: { considered: 0, analysed: 0, skipped: 0, partial: false, capped: false, limit: 300 },
      report: { totals: { runs: 0, ok: 0, failed: 0, flagged: 0, interrupted: 0, unclear: 0, problems: 0, rate: 0 }, verdicts: { harness: 0, model: 0, environment: 0, unattributed: 0 }, causes: [], dimensions: [], tools: [], trend: [] },
      runs: [],
      matched: 0,
    });
    const html = markup(await renderComponent(file, { view: none, query: q() }));
    expect(html).toContain("No runs to analyse");
    expect(html).toContain("No traces recorded in the last 7 days.");
    expect(html).not.toContain('data-testid="failure-tiles"');
    const filtered = markup(await renderComponent(file, { view: none, query: q({ filter: { tool: "x" } }) }));
    expect(filtered).toContain("No runs match these filters");
  });

  test("a partial read is stated, not hidden", async () => {
    const html = markup(await renderComponent(file, { view: base({ sample: { considered: 500, analysed: 120, skipped: 0, partial: true, capped: true, limit: 300 } }), query: q() }));
    expect(html).toContain("the read stopped at its time limit");
    expect(html).toContain("only the newest 300 were read");
  });
});

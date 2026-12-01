/** Server-render of the cost views: the run's breakdown by purpose and the Costs page body, populated, partial and empty. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import type { CostBucket, CostRollup, RunCostBreakdown } from "../../cost-rollup.js";

const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const view = join(import.meta.dir, "RunCostBreakdownView.svelte");
const dash = join(import.meta.dir, "CostsDashboard.svelte");

const b = (key: string, costUsd: number, tokensIn: number, tokensOut: number, over: Partial<CostBucket> = {}): CostBucket => ({
  key, calls: 2, runs: 1, tokensIn, tokensOut, tokens: tokensIn + tokensOut, costUsd, costComplete: true, ...over,
});

const breakdown = (over: Partial<RunCostBreakdown> = {}): RunCostBreakdown => ({
  runId: "r1",
  totals: b("r1", 0.04, 1000, 200, { calls: 3 }),
  byPurpose: [b("think", 0.03, 900, 100), b("unattributed", 0.008, 0, 0, { calls: 0 }), b("classify", 0.002, 90, 10)],
  byModel: [b("anthropic/claude-sonnet-4-6", 0.038, 900, 100), b("anthropic/claude-haiku-4-5", 0.002, 90, 10)],
  source: "exchanges",
  ...over,
});

const rollup = (over: Partial<CostRollup> = {}): CostRollup => ({
  days: 30,
  totals: b("total", 0.54, 9000, 2300, { calls: 6 }),
  byPurpose: [b("unattributed", 0.508, 800, 200), b("think", 0.03, 6000, 2100)],
  byModel: [b("ollama/qwen3:4b", 0, 3000, 2000)],
  byAgent: [b("a1", 0.04, 1000, 200, { label: "Researcher" })],
  byDay: [b("2026-11-29", 0.5, 800, 200)],
  sample: { runs: 4, limit: 2000, capped: false },
  generatedAt: 0,
  ...over,
});

describe("RunCostBreakdownView", () => {
  test("shows the total, each purpose by name with spend and tokens, and the models", async () => {
    const html = markup(await renderComponent(view, { breakdown: breakdown() }));
    expect(html).toContain('data-testid="run-cost-breakdown"');
    expect(html).toContain("Reasoning (think)");
    expect(html).toContain("Classification");
    expect(html).toContain("Unattributed");
    expect(html).toContain("$0.030");
    expect(html).toContain("$0.0080");
    expect(html).toContain("1k (900 in, 100 out) tokens");
    expect(html).toContain("By model");
    expect(html).toContain("anthropic/claude-haiku-4-5");
    expect(html).not.toContain('data-testid="run-cost-partial"');
  });

  test("a partial total says it is a lower bound and still shows the tokens", async () => {
    const html = markup(await renderComponent(view, { breakdown: breakdown({ totals: b("r1", 0.01, 300, 0, { costComplete: false }), byPurpose: [b("verify", 0.01, 300, 0, { costComplete: false })], byModel: [] }) }));
    expect(html).toContain('data-testid="run-cost-partial"');
    expect(html).toContain("≥ $0.010");
    expect(html).toContain("300 (300 in, 0 out) tokens");
  });

  test("a run with no recorded calls and a legacy run (no purposes) are stated plainly", async () => {
    const none = markup(await renderComponent(view, { breakdown: breakdown({ totals: b("r1", 0, 0, 0, { calls: 0 }), byPurpose: [], byModel: [], source: "none" }) }));
    expect(none).toContain("No model calls with a cost were recorded");
    const legacy = markup(await renderComponent(view, { breakdown: breakdown({ source: "completed" }) }));
    expect(legacy).toContain("recorded without call purposes");
  });
});

describe("CostsDashboard", () => {
  test("totals, the sample line and the purpose breakdown", async () => {
    const html = markup(await renderComponent(dash, { rollup: rollup() }));
    expect(html).toContain('data-testid="costs-dashboard"');
    expect(html).toContain("4 runs in the last 30 days.");
    expect(html).toContain("Cost by purpose");
    expect(html).toContain("Reasoning (think)");
    expect(html).toContain("Model calls");
  });

  test("other groups: a free local model shows tokens and bars by tokens; an agent shows its name", async () => {
    const model = markup(await renderComponent(dash, { rollup: rollup(), initialGroup: "model" }));
    expect(model).toContain("ollama/qwen3:4b");
    expect(model).toContain("nothing here has a price");
    const agent = markup(await renderComponent(dash, { rollup: rollup(), initialGroup: "agent" }));
    expect(agent).toContain("Researcher");
  });

  test("partial spend, a capped read and an empty period are stated", async () => {
    const partial = markup(await renderComponent(dash, { rollup: rollup({ totals: b("total", 0.5, 1, 1, { costComplete: false }), sample: { runs: 4, limit: 2000, capped: true } }) }));
    expect(partial).toContain('data-testid="costs-partial"');
    expect(partial).toContain("Only the newest 2000 runs were read.");
    const empty = markup(await renderComponent(dash, { rollup: rollup({ sample: { runs: 0, limit: 2000, capped: false } }) }));
    expect(empty).toContain("No runs in this period");
  });
});

import { describe, expect, test } from "bun:test";
import {
  aggregateFailures,
  filterFacts,
  outcomeClassOf,
  problemRuns,
  type RunFact,
} from "../services/failure-aggregate.js";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 20, 12); // 2026-11-20 12:00 UTC

const fact = (over: Partial<RunFact> & { runId: string }): RunFact => ({
  model: "qwen3:4b",
  provider: "ollama",
  strategy: "reactive",
  startedAt: T0,
  cause: "none",
  headline: "Completed.",
  verdict: "not-failed",
  toolStats: [],
  ...over,
});

const failed = (runId: string, over: Partial<RunFact> = {}): RunFact =>
  fact({ runId, cause: "tool-failure", headline: "Tools kept failing.", verdict: "harness", ...over });

describe("outcomeClassOf", () => {
  test("splits causes into ok, flagged, interrupted, unclear and failed", () => {
    expect(outcomeClassOf("none")).toBe("ok");
    expect(outcomeClassOf("ungrounded-success")).toBe("flagged");
    expect(outcomeClassOf("success-with-warning")).toBe("flagged");
    expect(outcomeClassOf("user-stop")).toBe("interrupted");
    expect(outcomeClassOf("paused")).toBe("interrupted");
    expect(outcomeClassOf("incomplete-trace")).toBe("unclear");
    expect(outcomeClassOf("undetermined")).toBe("unclear");
    expect(outcomeClassOf("tool-failure")).toBe("failed");
    expect(outcomeClassOf("a-cause-from-a-newer-framework")).toBe("failed");
  });
});

describe("aggregateFailures", () => {
  test("zero runs gives an empty, well-formed report", () => {
    const r = aggregateFailures([]);
    expect(r.totals).toEqual({ runs: 0, ok: 0, failed: 0, flagged: 0, interrupted: 0, unclear: 0, problems: 0, rate: 0 });
    expect(r.causes).toEqual([]);
    expect(r.tools).toEqual([]);
    expect(r.trend).toEqual([]);
    expect(r.verdicts).toEqual({ harness: 0, model: 0, environment: 0, unattributed: 0 });
    for (const d of r.dimensions) expect(d.buckets).toEqual([]);
  });

  test("counts problems and rates; a clean run is not a problem", () => {
    const r = aggregateFailures(
      [failed("a"), failed("b"), fact({ runId: "c" }), fact({ runId: "d", cause: "ungrounded-success" }), fact({ runId: "e", cause: "user-stop" })]
    );
    expect(r.totals).toMatchObject({ runs: 5, ok: 1, failed: 2, flagged: 1, interrupted: 1, problems: 3 });
    expect(r.totals.rate).toBeCloseTo(3 / 5);
  });

  test("verdict split counts problem runs only; a flagged success without a verdict is unattributed", () => {
    const r = aggregateFailures(
      [
        failed("a", { verdict: "harness" }),
        failed("b", { verdict: "model", cause: "wrong-tool-arg" }),
        failed("c", { verdict: "environment", cause: "provider-error" }),
        fact({ runId: "d", cause: "ungrounded-success", verdict: "not-failed" }),
        fact({ runId: "e" }),
      ]
    );
    expect(r.verdicts).toEqual({ harness: 1, model: 1, environment: 1, unattributed: 1 });
  });

  test("causes are ranked by count with ties broken by name, each with its verdict split and share", () => {
    const r = aggregateFailures(
      [failed("a"), failed("b"), failed("c", { cause: "budget-cap", verdict: "model" }), failed("d", { cause: "aborted", verdict: "environment" })]
    );
    expect(r.causes.map((c) => [c.cause, c.count])).toEqual([["tool-failure", 2], ["aborted", 1], ["budget-cap", 1]]);
    expect(r.causes[0]).toMatchObject({ share: 0.5, headline: "Tools kept failing.", verdicts: { harness: 2 } });
  });

  test("dimension buckets rank by problems, then rate, and carry the top cause", () => {
    const r = aggregateFailures(
      [
        failed("a", { model: "m1" }),
        fact({ runId: "b", model: "m1" }),
        failed("c", { model: "m2" }),
        failed("d", { model: "m2", cause: "budget-cap", verdict: "model" }),
        failed("e", { model: "m2" }),
      ]
    );
    const model = r.dimensions.find((d) => d.id === "model");
    expect(model?.buckets.map((b) => b.key)).toEqual(["m2", "m1"]);
    expect(model?.buckets[0]).toMatchObject({ runs: 3, problems: 3, rate: 1, topCause: { cause: "tool-failure", count: 2 } });
    expect(model?.buckets[1]).toMatchObject({ runs: 2, problems: 1, rate: 0.5 });
  });

  test("a missing strategy or model buckets as unknown, never dropped", () => {
    const r = aggregateFailures([failed("a", { strategy: undefined, model: "unknown" })]);
    expect(r.dimensions.find((d) => d.id === "strategy")?.buckets[0]?.key).toBe("unknown");
    expect(r.dimensions.find((d) => d.id === "model")?.buckets[0]?.key).toBe("unknown");
  });

  test("dimensions are a registry: provider and strategy are reported beside model", () => {
    const r = aggregateFailures([failed("a")]);
    expect(r.dimensions.map((d) => d.id)).toEqual(["model", "provider", "strategy"]);
  });

  test("a long bucket list is cut with an honest remainder count", () => {
    const facts = Array.from({ length: 25 }, (_, i) => failed(`r${i}`, { model: `model-${String(i).padStart(2, "0")}` }));
    const model = aggregateFailures(facts).dimensions.find((d) => d.id === "model");
    expect(model?.buckets).toHaveLength(20);
    expect(model?.more).toBe(5);
  });

  test("the tool table sums calls and failures across runs, with runs affected and the most common error", () => {
    const r = aggregateFailures(
      [
        fact({ runId: "a", toolStats: [{ tool: "notion/notion-create-pages", calls: 2, failures: 2, sampleError: "validation: pages.0" }, { tool: "web-search", calls: 3, failures: 0 }] }),
        fact({ runId: "b", toolStats: [{ tool: "notion/notion-create-pages", calls: 1, failures: 1, sampleError: "validation: pages.0" }] }),
        fact({ runId: "c", toolStats: [{ tool: "notion/notion-create-pages", calls: 1, failures: 1, sampleError: "other" }] }),
      ]
    );
    expect(r.tools).toEqual([
      { tool: "notion/notion-create-pages", calls: 4, failures: 4, failureRate: 1, runsAffected: 3, topError: "validation: pages.0" },
    ]);
  });

  test("tools that never failed are left out of the failure table", () => {
    const r = aggregateFailures([fact({ runId: "a", toolStats: [{ tool: "web-search", calls: 5, failures: 0 }] })]);
    expect(r.tools).toEqual([]);
  });

  test("trend buckets problems by UTC day and fills the quiet days", () => {
    const r = aggregateFailures(
      [
        failed("a", { startedAt: T0 - 2 * DAY, verdict: "harness" }),
        fact({ runId: "b", startedAt: T0 - 2 * DAY }),
        failed("c", { startedAt: T0, verdict: "model", cause: "wrong-tool-arg" }),
      ]
    );
    expect(r.trend.map((p) => [p.day, p.runs, p.problems])).toEqual([
      ["2026-11-18", 2, 1],
      ["2026-11-19", 0, 0],
      ["2026-11-20", 1, 1],
    ]);
    expect(r.trend[0]).toMatchObject({ harness: 1, model: 0, environment: 0 });
    expect(r.trend[2]).toMatchObject({ harness: 0, model: 1 });
  });

  test("a run with no start time is counted but left out of the trend", () => {
    const r = aggregateFailures([failed("a", { startedAt: 0 })]);
    expect(r.totals.problems).toBe(1);
    expect(r.trend).toEqual([]);
  });

  test("the same input gives the same report (ties are stable)", () => {
    const facts = [failed("a", { model: "x" }), failed("b", { model: "y" }), failed("c", { model: "z" })];
    expect(aggregateFailures(facts)).toEqual(aggregateFailures([...facts].reverse()));
  });
});

describe("filterFacts / problemRuns", () => {
  const facts = [
    failed("a", { model: "m1", startedAt: T0 }),
    failed("b", { model: "m2", cause: "budget-cap", verdict: "model", startedAt: T0 + 1 }),
    fact({ runId: "c", model: "m1", toolStats: [{ tool: "notion/notion-create-pages", calls: 1, failures: 1 }] }),
    fact({ runId: "d", model: "m1" }),
  ];

  test("every key narrows: model, provider, strategy, tool, cause, verdict", () => {
    expect(filterFacts(facts, { model: "m1" }).map((f) => f.runId)).toEqual(["a", "c", "d"]);
    expect(filterFacts(facts, { provider: "ollama", strategy: "reactive" })).toHaveLength(4);
    expect(filterFacts(facts, { tool: "notion/notion-create-pages" }).map((f) => f.runId)).toEqual(["c"]);
    expect(filterFacts(facts, { cause: "budget-cap" }).map((f) => f.runId)).toEqual(["b"]);
    expect(filterFacts(facts, { verdict: "model" }).map((f) => f.runId)).toEqual(["b"]);
    expect(filterFacts(facts, { model: "m1", cause: "budget-cap" })).toEqual([]);
    expect(filterFacts(facts, {})).toHaveLength(4);
  });

  test("the unknown bucket is filterable", () => {
    const f = [failed("a", { strategy: undefined })];
    expect(filterFacts(f, { strategy: "unknown" })).toHaveLength(1);
  });

  test("problemRuns lists failed, flagged and tool-failing runs newest first, capped", () => {
    const rows = problemRuns(facts, 10);
    expect(rows.map((r) => r.runId)).toEqual(["b", "a", "c"]);
    expect(rows[2]).toMatchObject({ outcome: "ok", toolFailures: 1 });
    expect(problemRuns(facts, 1).map((r) => r.runId)).toEqual(["b"]);
  });
});

import { describe, expect, test } from "bun:test";
import {
  apiQueryOf,
  barPercent,
  describeTrend,
  failuresHref,
  fetchFailures,
  percent,
  queryFromParams,
  sampleLine,
  stackSegments,
  startedLabel,
  trendBars,
  verdictLabel,
  withFilter,
  withoutFilter,
  withWindow,
  type FailureView,
} from "./failures.js";

const view = (sample: Partial<FailureView["sample"]> = {}, window: FailureView["window"] = "7d"): FailureView => ({
  window,
  filter: {},
  sample: { considered: 206, analysed: 195, skipped: 11, partial: false, capped: false, limit: 300, ...sample },
  report: {
    totals: { runs: 195, ok: 128, failed: 32, flagged: 26, interrupted: 9, unclear: 0, problems: 58, rate: 0.3 },
    verdicts: { harness: 22, model: 5, environment: 20, unattributed: 11 },
    causes: [],
    dimensions: [],
    tools: [],
    trend: [],
  },
  runs: [],
  matched: 195,
  generatedAt: 0,
});

describe("URL state", () => {
  test("reads the window and every registered filter; ignores unknown keys and blanks", () => {
    const q = queryFromParams(new URLSearchParams("window=30d&model=qwen3%3A4b&tool=&bogus=1&cause=tool-failure"));
    expect(q).toEqual({ window: "30d", filter: { model: "qwen3:4b", cause: "tool-failure" } });
  });

  test("an unknown or missing window is the default", () => {
    expect(queryFromParams(new URLSearchParams("window=1y")).window).toBe("7d");
    expect(queryFromParams(new URLSearchParams("")).window).toBe("7d");
  });

  test("the href round-trips the state and leaves out the default window", () => {
    const q = { window: "30d", filter: { model: "a/b c", verdict: "harness" } } as const;
    expect(failuresHref(q)).toBe("/runs/failures?window=30d&model=a%2Fb+c&verdict=harness");
    expect(queryFromParams(new URL(`http://x${failuresHref(q)}`).searchParams)).toEqual(q);
    expect(failuresHref({ window: "7d", filter: {} })).toBe("/runs/failures");
  });

  test("clicking a number sets a filter, clicking it again clears it; the window stays", () => {
    const base = { window: "30d", filter: { model: "m" } } as const;
    const a = withFilter(base, "tool", "http-get");
    expect(a).toEqual({ window: "30d", filter: { model: "m", tool: "http-get" } });
    expect(withFilter(a, "tool", "http-get")).toEqual(base);
    expect(withoutFilter(a, "model").filter).toEqual({ tool: "http-get" });
    expect(withWindow(a, "all")).toEqual({ window: "all", filter: a.filter });
  });

  test("the API query always carries the window", () => {
    expect(apiQueryOf({ window: "7d", filter: { tool: "x" } })).toBe("?window=7d&tool=x");
  });

  test("fetchFailures asks the API and throws on a server error", async () => {
    const seen: string[] = [];
    const ok = await fetchFailures({ window: "30d", filter: { model: "m" } }, async (u) => {
      seen.push(u);
      return new Response(JSON.stringify(view()), { status: 200 });
    });
    expect(ok.matched).toBe(195);
    expect(seen[0]).toContain("/api/runs/failures?window=30d&model=m");
    await expect(fetchFailures({ window: "7d", filter: {} }, async () => new Response("", { status: 500 }))).rejects.toThrow("Server returned 500");
  });
});

describe("wording", () => {
  test("the sample line says how much was read, never more", () => {
    expect(sampleLine(view())).toBe("Based on 206 traces in the last 7 days, 195 analysed as runs; 11 skipped: sub-agent runs, direct model calls or unreadable files.");
    expect(sampleLine(view({ skipped: 0, considered: 195 }))).toBe("Based on 195 traces in the last 7 days, 195 analysed as runs.");
    expect(sampleLine(view({ considered: 1786, analysed: 263, capped: true, skipped: 0 }, "30d"))).toContain("only the newest 300 were read");
    expect(sampleLine(view({ partial: true }))).toContain("the read stopped at its time limit");
    expect(sampleLine(view({ considered: 0, analysed: 0, skipped: 0 }))).toBe("No traces recorded in the last 7 days.");
    expect(sampleLine(view({ considered: 1, analysed: 1, skipped: 0 }))).toContain("1 trace in");
  });

  test("percent and verdict labels", () => {
    expect(percent(0)).toBe("0%");
    expect(percent(0.004)).toBe("<1%");
    expect(percent(0.297)).toBe("30%");
    expect(startedLabel(0)).toBe("unknown time");
    expect(startedLabel(new Date(2026, 10, 20, 9, 5).getTime())).toBe("2026-11-20 09:05");
    expect(verdictLabel("harness")).toBe("Harness");
    expect(verdictLabel("not-failed")).toBe("Not failed");
    expect(verdictLabel("from-a-newer-framework")).toBe("from-a-newer-framework");
  });
});

describe("chart geometry", () => {
  test("stack segments keep display order, skip zeros and sum to 1", () => {
    const s = stackSegments({ harness: 2, model: 0, environment: 1, unattributed: 1 });
    expect(s.map((x) => x.id)).toEqual(["harness", "environment", "unattributed"]);
    expect(s.reduce((n, x) => n + x.share, 0)).toBeCloseTo(1);
    expect(stackSegments({ harness: 0, model: 0, environment: 0, unattributed: 0 })).toEqual([]);
  });

  test("bar widths scale to the max and a nonzero value stays visible", () => {
    expect(barPercent(5, 10)).toBe(50);
    expect(barPercent(1, 1000)).toBe(2);
    expect(barPercent(0, 10)).toBe(0);
    expect(barPercent(3, 0)).toBe(0);
  });

  test("trend columns scale to the busiest day, with problems drawn inside", () => {
    const bars = trendBars(
      [
        { day: "2026-11-18", runs: 10, problems: 5, harness: 3, model: 1, environment: 1 },
        { day: "2026-11-19", runs: 0, problems: 0, harness: 0, model: 0, environment: 0 },
        { day: "2026-11-20", runs: 5, problems: 1, harness: 1, model: 0, environment: 0 },
      ],
      300,
      100,
    );
    expect(bars.map((b) => b.runsHeight)).toEqual([100, 0, 50]);
    expect(bars.map((b) => b.problemsHeight)).toEqual([50, 0, 10]);
    expect(bars[0]!.x).toBeGreaterThanOrEqual(0);
    expect(bars[2]!.x + bars[2]!.width).toBeLessThanOrEqual(300);
    expect(trendBars([], 300, 100)).toEqual([]);
    expect(describeTrend([{ day: "2026-11-18", runs: 10, problems: 5, harness: 0, model: 0, environment: 0 }])).toBe("5 of 10 runs failed or were doubted between 2026-11-18 and 2026-11-18.");
  });
});

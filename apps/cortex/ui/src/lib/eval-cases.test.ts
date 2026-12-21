import { describe, expect, it } from "bun:test";
import {
  checksSummary,
  createCase,
  describeExpectation,
  expectationsOfRows,
  fetchDraft,
  gateDecisionView,
  ledgerDimensionLabel,
  newRow,
  passRateLabel,
  progressLabel,
  regressed,
  rowOfExpectation,
  runSet,
  runSetGate,
  trendBars,
  trendPointLabel,
  verdictView,
  type Expectation,
  type HistoryDot,
  type TrendPoint,
} from "./eval-cases.js";

describe("verdictView", () => {
  it("names each verdict in plain words and keeps 'not graded' apart from a failure", () => {
    expect(verdictView("pass")).toEqual({ label: "Passed", tone: "ok" });
    expect(verdictView("fail").tone).toBe("bad");
    expect(verdictView("inconclusive").label).toBe("Undecided");
    expect(verdictView("error").label).toBe("Not graded");
    expect(verdictView("skipped").label).toBe("Not asked");
  });
});

describe("describeExpectation", () => {
  it("reads as a sentence", () => {
    expect(describeExpectation({ kind: "includes", value: "42" })).toBe("Output includes “42”");
    expect(describeExpectation({ kind: "excludes", value: "sorry", caseInsensitive: true })).toBe("Output does not include “sorry” (any case)");
    expect(describeExpectation({ kind: "tool-called", tool: "web-search" })).toBe("Calls web-search");
    expect(describeExpectation({ kind: "max-iterations", value: 1 })).toBe("At most 1 iteration");
    expect(describeExpectation({ kind: "max-cost-usd", value: 0.05 })).toBe("Costs at most $0.05");
    expect(describeExpectation({ kind: "regex", pattern: "\\d+", flags: "i" })).toBe("Output matches /\\d+/i");
  });
});

describe("expectationsOfRows", () => {
  it("builds expectations from rows, ignoring blank ones", () => {
    const r = expectationsOfRows([newRow("includes", "42", true), newRow("includes", "   "), newRow("tool-called", " web-search "), newRow("max-iterations", "5"), newRow("max-cost-usd", "0.1"), newRow("rubric", "polite")]);
    expect(r).toEqual({
      ok: true,
      expectations: [
        { kind: "includes", value: "42", caseInsensitive: true },
        { kind: "tool-called", tool: "web-search" },
        { kind: "max-iterations", value: 5 },
        { kind: "max-cost-usd", value: 0.1 },
        { kind: "rubric", criterion: "polite" },
      ],
    });
  });

  it("names the first problem: no rows, a bad pattern, a bad number", () => {
    const err = (rows: Parameters<typeof expectationsOfRows>[0]): string => {
      const r = expectationsOfRows(rows);
      return r.ok ? "" : r.error;
    };
    expect(err([])).toContain("at least one");
    expect(err([newRow("includes", "")])).toContain("at least one");
    expect(err([newRow("regex", "(")])).toContain("regular expression");
    expect(err([newRow("max-iterations", "2.5")])).toContain("whole number");
    expect(err([newRow("max-iterations", "0")])).toContain("whole number");
    expect(err([newRow("max-cost-usd", "-1")])).toContain("dollars");
  });

  it("round-trips an expectation through a row", () => {
    const all: Expectation[] = [
      { kind: "includes", value: "a", caseInsensitive: true },
      { kind: "output-equals", value: "b" },
      { kind: "regex", pattern: "c+" },
      { kind: "tool-not-called", tool: "shell-execute" },
      { kind: "max-iterations", value: 3 },
      { kind: "max-cost-usd", value: 0.25 },
      { kind: "rubric", criterion: "d" },
    ];
    const back = expectationsOfRows(all.map(rowOfExpectation));
    expect(back).toEqual({ ok: true, expectations: all });
  });
});

describe("results, progress and trend words", () => {
  it("summarises checks without counting the ones never asked", () => {
    const e: Expectation = { kind: "includes", value: "x" };
    expect(checksSummary([{ expectation: e, verdict: "pass", detail: "" }, { expectation: e, verdict: "fail", detail: "" }, { expectation: e, verdict: "skipped", detail: "" }])).toBe("1 of 2 checks passed");
    expect(checksSummary([{ expectation: e, verdict: "pass", detail: "" }])).toBe("1 of 1 check passed");
  });

  it("labels progress and pass rate", () => {
    expect(progressLabel({ done: 2, total: 5 })).toBe("2 of 5 cases");
    expect(progressLabel({ done: 0, total: 1 })).toBe("0 of 1 case");
    expect(passRateLabel(0.8)).toBe("80%");
    const p: TrendPoint = { batchId: "b", at: 1, total: 5, passed: 4, failed: 1, inconclusive: 0, errored: 0, passRate: 0.8 };
    expect(trendPointLabel(p)).toBe("4 of 5 passed (80%)");
  });

  it("flags a regression only when the latest is not a pass and the one before was", () => {
    const dot = (verdict: HistoryDot["verdict"], id: number): HistoryDot => ({ id, at: id, verdict });
    expect(regressed([dot("fail", 2), dot("pass", 1)])).toBe(true);
    expect(regressed([dot("pass", 2), dot("pass", 1)])).toBe(false);
    expect(regressed([dot("fail", 2), dot("fail", 1)])).toBe(false);
    expect(regressed([dot("fail", 1)])).toBe(false);
    expect(regressed([])).toBe(false);
  });

  it("scales bars 0..100% and keeps every rate visible, 0% as a 2px tick", () => {
    const pt = (i: number, rate: number): TrendPoint => ({ batchId: `b${i}`, at: i, total: 10, passed: rate * 10, failed: 0, inconclusive: 0, errored: 0, passRate: rate });
    const bars = trendBars([pt(0, 1), pt(1, 0.5), pt(2, 0.01), pt(3, 0)], 600, 100);
    expect(bars.map((b) => b.height)).toEqual([100, 50, 2, 2]);
    expect(trendBars([], 600, 100)).toEqual([]);
  });
});

describe("client", () => {
  it("sends the source beside the case, and reports a server error in its words", async () => {
    let seen: { url: string; body: unknown } | undefined;
    const ok = (async (url: string, init?: RequestInit) => {
      seen = { url, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      return new Response(JSON.stringify({ id: "ec1", dropped: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await createCase("es1", { name: "n", expectations: [{ kind: "includes", value: "x" }], source: { runId: "r1" } }, ok);
    expect(r.ok).toBe(true);
    expect(seen?.url).toContain("/api/evals/sets/es1/cases");
    expect(seen?.body).toMatchObject({ name: "n", runId: "r1", expectations: [{ kind: "includes", value: "x" }] });

    const bad = (async () => new Response(JSON.stringify({ error: "A set holds at most 50 cases." }), { status: 409 })) as unknown as typeof fetch;
    expect(await createCase("es1", { expectations: [{ kind: "includes", value: "x" }] }, bad)).toEqual({ ok: false, error: "A set holds at most 50 cases." });
  });

  it("builds the draft query for a run and for a chat turn, and sends concurrency with a set run", async () => {
    const urls: string[] = [];
    const bodies: unknown[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      urls.push(url);
      bodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await fetchDraft({ runId: "r 1" }, f);
    await fetchDraft({ sessionId: "s1", turnId: 7 }, f);
    await runSet("es1", { model: "m" }, 2, f);
    expect(urls[0]).toContain("/draft?runId=r%201");
    expect(urls[1]).toContain("/draft?sessionId=s1&turnId=7");
    expect(bodies[2]).toEqual({ model: "m", concurrency: 2 });
  });

  it("round-trips structured-output JSON Schema, formats RunLedger labels, and calls POST /sets/:id/gate", async () => {
    const schemaExp: Expectation = { kind: "structured-output", jsonSchema: { type: "object", required: ["ok"] } };
    const row = rowOfExpectation(schemaExp);
    expect(expectationsOfRows([row])).toEqual({ ok: true, expectations: [schemaExp] });
    expect(expectationsOfRows([newRow("structured-output", "{not-json")]).ok).toBe(false);
    expect(ledgerDimensionLabel("context-efficiency-ratio")).toBe("Context Eff");
    expect(ledgerDimensionLabel("verification-cost-overhead")).toBe("Verify Cost");
    expect(ledgerDimensionLabel("trajectory-recovery-rate")).toBe("Recovery");
    expect(ledgerDimensionLabel("memory-hygiene-index")).toBe("Mem Hygiene");
    expect(gateDecisionView("default-on").tone).toBe("ok");
    expect(gateDecisionView("reject").tone).toBe("bad");

    let calledUrl = "";
    const mockFetch = (async (url: string) => {
      calledUrl = url;
      return new Response(JSON.stringify({ setId: "es1", verdict: { decision: "default-on" } }), { status: 200 });
    }) as unknown as typeof fetch;
    const res = await runSetGate("es1", {}, mockFetch);
    expect(res.ok).toBe(true);
    expect(calledUrl).toContain("/api/evals/sets/es1/gate");
  });
});

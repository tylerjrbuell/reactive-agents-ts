import { describe, expect, test } from "bun:test";
import { contextPressureOf, contextWindowOf, pressureTone, type ContextEventLike } from "../src/index.js";

const ev = (type: string, payload: Record<string, unknown>): ContextEventLike => ({ type, ts: 0, payload });

describe("contextPressureOf", () => {
  test("the latest ContextPressure event wins", () => {
    const r = contextPressureOf([
      ev("ContextPressure", { utilizationPct: 20, level: "low", tokensUsed: 100, tokensAvailable: 900 }),
      ev("ContextPressure", { utilizationPct: 91, level: "critical", tokensUsed: 910, tokensAvailable: 90 }),
    ]);
    expect(r).toMatchObject({ utilizationPct: 91, level: "critical", tokensUsed: 910, tokensAvailable: 90, isFallback: false });
  });

  test("a malformed event degrades to zeros and a low level", () => {
    expect(contextPressureOf([ev("ContextPressure", { level: "bogus" })])).toMatchObject({ utilizationPct: 0, level: "low", tokensUsed: 0, isFallback: false });
  });

  test("without pressure events it falls back to iteration progress", () => {
    const r = contextPressureOf([ev("LLMRequestCompleted", { tokensUsed: 500 }), ev("ReasoningIterationProgress", { iteration: 4, maxIterations: 5 })]);
    expect(r).toMatchObject({ isFallback: true, utilizationPct: 80, level: "high", tokensUsed: 500, iteration: 4, maxIterations: 5 });
    expect(r?.tokensAvailable).toBeUndefined();
  });

  test("request tokens may be an object with a total; completed totals back-fill when requests report 0", () => {
    expect(contextPressureOf([ev("LLMRequestCompleted", { tokensUsed: { total: 70 } })])?.tokensUsed).toBe(70);
    expect(contextPressureOf([ev("LLMRequestCompleted", { tokensUsed: 0 }), ev("AgentCompleted", { totalTokens: 1200 })])?.tokensUsed).toBe(1200);
    expect(contextPressureOf([ev("AgentCompleted", { totalTokens: 400 }), ev("FinalAnswerProduced", { totalTokens: 900 })])?.tokensUsed).toBe(900);
  });

  test("levels step at 45, 75 and 90 percent of the iteration budget", () => {
    const at = (i: number) => contextPressureOf([ev("ReasoningIterationProgress", { iteration: i, maxIterations: 100 })])?.level;
    expect([at(44), at(45), at(75), at(90)]).toEqual(["low", "medium", "high", "critical"]);
  });

  test("nothing to show is null", () => {
    expect(contextPressureOf([])).toBeNull();
    expect(contextPressureOf([ev("Other", {})])).toBeNull();
  });

  test("tone is loud only for the two upper levels", () => {
    expect(["low", "medium", "high", "critical"].map((l) => pressureTone(l as "low"))).toEqual(["neutral", "neutral", "warn", "bad"]);
  });
});

describe("contextWindowOf", () => {
  test("the latest ContextPressure's used + available is the window", () => {
    const e = (used: number, avail: number) => ev("ContextPressure", { tokensUsed: used, tokensAvailable: avail });
    expect(contextWindowOf([e(100, 900), e(500, 7692)])).toBe(8192);
    expect(contextWindowOf([])).toBeUndefined();
    expect(contextWindowOf([ev("ContextPressure", { tokensUsed: { total: 3 } })])).toBeUndefined();
  });
});

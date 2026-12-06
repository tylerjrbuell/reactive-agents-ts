import { describe, expect, test } from "bun:test";
import { contextPressureOf, contextWindowOf, pressureTone, pressureWindowOf, type ContextEventLike } from "../src/index.js";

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

  test("a reading on a guessed window is skipped: a guess never passes as a confirmed window", () => {
    const guess = ev("ContextPressure", { tokensUsed: 500, tokensAvailable: 3596, windowSource: "estimated" });
    expect(contextWindowOf([guess])).toBeUndefined();
    const real = ev("ContextPressure", { tokensUsed: 100, tokensAvailable: 900, windowSource: "capability" });
    expect(contextWindowOf([real, guess])).toBe(1000);
  });
});

describe("pressureWindowOf", () => {
  test("a confirmed window is returned, even when full", () => {
    expect(pressureWindowOf({ tokensUsed: 100, tokensAvailable: 900 })).toEqual({ tokens: 1000, estimated: false });
    expect(pressureWindowOf({ tokensUsed: 1000, tokensAvailable: 0, windowSource: "provider" })).toEqual({ tokens: 1000, estimated: false });
  });

  test("a guessed window is marked estimated", () => {
    expect(pressureWindowOf({ tokensUsed: 400, tokensAvailable: 3696, windowSource: "estimated" })).toEqual({ tokens: 4096, estimated: true });
  });

  test("a guessed window the prompt already filled is disproven: no window", () => {
    expect(pressureWindowOf({ tokensUsed: 623_100, tokensAvailable: 0, windowSource: "estimated" })).toBeUndefined();
  });

  test("no window at all is undefined", () => {
    expect(pressureWindowOf({ tokensUsed: 0, tokensAvailable: 0 })).toBeUndefined();
  });
});

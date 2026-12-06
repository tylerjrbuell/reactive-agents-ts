import { describe, expect, test } from "bun:test";
import { contextMeterView } from "./context-meter-view.js";
import { contextOfPressure } from "./chat-pressure-context.js";

describe("contextMeterView", () => {
  test("a confirmed reading reads as before", () => {
    const v = contextMeterView({ tokensUsed: 11_500, windowTokens: 128_000, utilizationPct: 9, level: "low" });
    expect(v.head).toBe("context 9%");
    expect(v.tokens).toBe("11.5k / 128k");
    expect(v.windowNote).toBeUndefined();
    expect(v.rows).toEqual([
      ["Context used", `${(11_500).toLocaleString()} of ${(128_000).toLocaleString()} tokens`],
      ["Window", "9% full"],
    ]);
  });

  test("a reading on a guessed window reads as an unconfirmed estimate", () => {
    const v = contextMeterView({ tokensUsed: 11_500, windowTokens: 128_000, utilizationPct: 9, level: "low", windowEstimated: true });
    expect(v.head).toBe("context ~9%");
    expect(v.tokens).toBe("11.5k / ~128k");
    expect(v.rows).toContainEqual(["Window", "~9% of 128k (window not confirmed)"]);
    expect(v.windowNote).toContain("fallback guess");
  });

  test("a confirmed full window alarms; a guessed one never does", () => {
    const full = { tokensUsed: 3_900, windowTokens: 4_096, utilizationPct: 95, level: "critical" as const };
    expect(contextMeterView(full)).toMatchObject({ tone: "bad", filling: true });
    expect(contextMeterView({ ...full, windowEstimated: true })).toMatchObject({ tone: "neutral", filling: false });
  });

  test("tokens only (no window) and no reading", () => {
    expect(contextMeterView({ tokensUsed: 623_100 })).toMatchObject({ head: "context", tokens: "623.1k", fill: 0 });
    const none = contextMeterView(undefined);
    expect(none.head).toBe("no reading yet");
    expect(none.tokens).toBeUndefined();
  });
});

describe("contextOfPressure", () => {
  const pressure = { tokensUsed: 400, tokensAvailable: 3_696, utilizationPct: 10, level: "low" as const };

  test("a confirmed window maps as is", () => {
    expect(contextOfPressure({ ...pressure, windowSource: "capability" })).toEqual({ tokensUsed: 400, windowTokens: 4_096, utilizationPct: 10, level: "low" });
    expect(contextOfPressure(pressure)).toEqual({ tokensUsed: 400, windowTokens: 4_096, utilizationPct: 10, level: "low" });
  });

  test("a guessed window is kept and marked", () => {
    expect(contextOfPressure({ ...pressure, windowSource: "estimated" })).toEqual({ tokensUsed: 400, windowTokens: 4_096, utilizationPct: 10, level: "low", windowEstimated: true });
  });

  test("a guess the prompt disproved leaves tokens only", () => {
    expect(contextOfPressure({ tokensUsed: 623_100, tokensAvailable: 0, utilizationPct: 100, level: "critical", windowSource: "estimated" })).toEqual({ tokensUsed: 623_100 });
  });
});

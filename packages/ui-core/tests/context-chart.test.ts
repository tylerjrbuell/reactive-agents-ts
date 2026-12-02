import { describe, expect, test } from "bun:test";
import {
  attributeContext,
  barLayout,
  contextTimeline,
  describeAttribution,
  describePoint,
  describeTimeline,
  donutSegments,
  formatShare,
  formatContextTokens,
  rankedSections,
  windowLineY,
  type ContextCall,
} from "../src/index.js";

const text = (tokens: number): string => "x".repeat(tokens * 4);
const call = (id: number, fields: Partial<ContextCall> = {}): ContextCall => ({ id, position: id, iteration: id, lane: "main", ...fields });
const calls = [call(1, { systemPrompt: text(100), messages: [{ role: "tool", content: text(300) }] }), call(2, { systemPrompt: text(100) })];

describe("formatting", () => {
  test("tokens and shares read short and never NaN", () => {
    expect(formatContextTokens(950)).toBe("950");
    expect(formatContextTokens(1234)).toBe("1.2k");
    expect(formatContextTokens(12_400)).toBe("12k");
    expect(formatContextTokens(Number.NaN)).toBe("0");
    expect(formatShare(0.5)).toBe("50%");
    expect(formatShare(0.004)).toBe("<1%");
    expect(formatShare(Number.NaN)).toBe("0%");
  });
});

describe("donutSegments", () => {
  test("one arc per non-empty section, lengths proportional, starts chained", () => {
    const segs = donutSegments(attributeContext(calls[0]!).sections, 40);
    expect(segs.map((s) => s.id)).toEqual(["system", "toolResults"]);
    const circ = 2 * Math.PI * 40;
    expect(Number(segs[0]!.dasharray.split(" ")[0])).toBeCloseTo(0.25 * circ - 1.5, 4);
    expect(segs[0]!.dashoffset).toBe(-0);
    expect(segs[1]!.dashoffset).toBeCloseTo(-0.25 * circ, 4);
  });

  test("nothing attributed draws nothing; one section fills the ring without a gap", () => {
    expect(donutSegments(attributeContext(call(1)).sections, 40)).toEqual([]);
    const seg = donutSegments(attributeContext(call(1, { systemPrompt: text(10) })).sections, 40);
    expect(seg).toHaveLength(1);
    expect(Number(seg[0]!.dasharray.split(" ")[0])).toBeCloseTo(2 * Math.PI * 40, 4);
  });
});

describe("barLayout", () => {
  test("bars stack inside the plot, scaled to the window", () => {
    const t = contextTimeline(calls, 800);
    const bars = barLayout(t, 200, 100);
    expect(bars).toHaveLength(2);
    // first call: 400 of 800 tokens, half the plot height
    expect(bars[0]!.top).toBeCloseTo(50, 6);
    expect(bars[0]!.segments.reduce((n, s) => n + s.h, 0)).toBeCloseTo(50, 6);
    expect(windowLineY(t, 100)).toBe(0);
    expect(bars.every((b) => b.x >= 0 && b.x + b.w <= 200)).toBe(true);
  });

  test("empty timeline and zero size are empty; no window has no line", () => {
    expect(barLayout(contextTimeline([]), 200, 100)).toEqual([]);
    expect(barLayout(contextTimeline(calls), 0, 100)).toEqual([]);
    expect(windowLineY(contextTimeline(calls), 100)).toBeUndefined();
  });

  test("a window larger than the biggest call keeps bars below the window line", () => {
    const t = contextTimeline(calls, 4000);
    const [first] = barLayout(t, 200, 100);
    expect(first!.top).toBeGreaterThan(windowLineY(t, 100)!);
  });
});

describe("describe*", () => {
  test("describeAttribution names every slice, the window, and what is not recorded", () => {
    const d = describeAttribution(attributeContext(calls[0]!, 1600));
    expect(d).toContain("400 tokens (estimated)");
    expect(d).toContain("25% of a 1.6k window");
    expect(d).toContain("System prompt 100 (25%)");
    expect(d).toContain("Tool results 300 (75%)");
    expect(d).toContain("Not recorded:");
    expect(d).toContain("tool schemas");
  });

  test("describeAttribution of an empty call says nothing is attributed", () => {
    expect(describeAttribution(attributeContext(call(1)))).toContain("Nothing attributed");
  });

  test("describePoint and describeTimeline read as sentences with the peak", () => {
    const t = contextTimeline(calls, 1600);
    expect(describePoint(t.points[0]!)).toBe("Iteration 1: 400 tokens, 25% of the window. Largest: tool results (75%)");
    expect(describeTimeline(t)).toBe("Context size for 2 model calls against a 1.6k token window. Peak 400 tokens at iteration 1.");
    expect(describeTimeline(contextTimeline([]))).toBe("No model calls.");
    expect(describeTimeline(contextTimeline([calls[0]!]))).toContain("1 model call (window size unknown)");
  });
});

describe("rankedSections", () => {
  test("held sections only, largest first, ties in section order", () => {
    const a = attributeContext(call(1, { systemPrompt: text(100), messages: [{ role: "tool", content: text(300) }, { role: "user", content: text(100) }] }));
    expect(rankedSections(a).map((s) => s.id)).toEqual(["toolResults", "system", "history"]);
    expect(rankedSections(attributeContext(call(1)))).toEqual([]);
  });
});

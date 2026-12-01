import { describe, expect, test } from "bun:test";
import type { TraceEvent } from "@reactive-agents/trace";
import { buildCallInspections, type TracedEvent } from "./llm-call-inspection.js";
import { attributeContext, contextTimeline } from "./context-attribution.js";
import { barLayout, describeAttribution, donutSegments, formatShare, formatTokens, windowLineY } from "./context-chart.js";

const ev = (seq: number, iteration: number, fields: Record<string, unknown>): TracedEvent => ({
  seq,
  iteration,
  event: { runId: "r", timestamp: seq, iter: iteration, seq, ...fields } as unknown as TraceEvent,
});
const text = (tokens: number): string => "x".repeat(tokens * 4);
const calls = buildCallInspections([
  ev(1, 1, { kind: "llm-exchange", systemPrompt: text(100), messages: [{ role: "tool", content: text(300) }] }),
  ev(2, 2, { kind: "llm-exchange", systemPrompt: text(100) }),
]);

describe("formatting", () => {
  test("tokens and shares read short and never NaN", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(1234)).toBe("1.2k");
    expect(formatTokens(12_400)).toBe("12k");
    expect(formatTokens(Number.NaN)).toBe("0");
    expect(formatShare(0.5)).toBe("50%");
    expect(formatShare(0.004)).toBe("<1%");
    expect(formatShare(Number.NaN)).toBe("0%");
  });
});

describe("donutSegments", () => {
  test("one arc per non-empty section, lengths proportional, starts chained", () => {
    const a = attributeContext(calls[0]!);
    const segs = donutSegments(a.sections, 40);
    expect(segs.map((s) => s.id)).toEqual(["system", "toolResults"]);
    const circ = 2 * Math.PI * 40;
    const sysLen = Number(segs[0]!.dasharray.split(" ")[0]);
    expect(sysLen).toBeCloseTo(0.25 * circ - 1.5, 4);
    expect(segs[0]!.dashoffset).toBe(-0);
    expect(segs[1]!.dashoffset).toBeCloseTo(-0.25 * circ, 4);
  });

  test("nothing attributed draws nothing; one section fills the ring without a gap", () => {
    const [c] = buildCallInspections([ev(1, 1, { kind: "llm-exchange" })]);
    expect(donutSegments(attributeContext(c!).sections, 40)).toEqual([]);
    const [only] = buildCallInspections([ev(1, 1, { kind: "llm-exchange", systemPrompt: text(10) })]);
    const seg = donutSegments(attributeContext(only!).sections, 40);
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
});

describe("describeAttribution", () => {
  test("names every slice, the window, and what is not recorded", () => {
    const d = describeAttribution(attributeContext(calls[0]!, 1600));
    expect(d).toContain("400 tokens (estimated)");
    expect(d).toContain("25% of a 1.6k window");
    expect(d).toContain("System prompt 100 (25%)");
    expect(d).toContain("Tool results 300 (75%)");
    expect(d).toContain("Not recorded:");
    expect(d).toContain("tool schemas");
  });
});

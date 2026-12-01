import { describe, expect, test } from "bun:test";
import type { TraceEvent } from "@reactive-agents/trace";
import { buildCallInspections, type CallInspection, type TracedEvent } from "./llm-call-inspection.js";
import {
  attributeContext,
  contextFindings,
  contextTimeline,
  contextWindowOf,
  estimateTokens,
  type RecordedContextSource,
} from "./context-attribution.js";

const ev = (seq: number, iteration: number, fields: Record<string, unknown>): TracedEvent => ({
  seq,
  iteration,
  event: { runId: "r", timestamp: seq, iter: iteration, seq, ...fields } as unknown as TraceEvent,
});
const text = (tokens: number): string => "x".repeat(tokens * 4);
const call = (seq: number, iteration: number, fields: Record<string, unknown> = {}): TracedEvent =>
  ev(seq, iteration, { kind: "llm-exchange", model: "m", purpose: "think", response: { content: "ok" }, ...fields });
const build = (events: TracedEvent[]): CallInspection[] => buildCallInspections(events);
const sec = (a: ReturnType<typeof attributeContext>, id: string) => a.sections.find((s) => s.id === id)!;

describe("attributeContext", () => {
  const full = build([
    call(1, 1, {
      systemPrompt: text(400),
      toolSchemaNames: ["a", "b"],
      messages: [
        { role: "user", content: text(100) },
        { role: "assistant", content: text(50) },
        { role: "tool", content: text(200) },
      ],
    }),
  ])[0]!;

  test("sections sum to the total and shares sum to ~1", () => {
    const a = attributeContext(full);
    expect(a.total).toBe(400 + 100 + 50 + 200);
    expect(a.sections.reduce((n, s) => n + s.share, 0)).toBeCloseTo(1, 6);
    expect(sec(a, "system").tokens).toBe(400);
    expect(sec(a, "history").tokens).toBe(100);
    expect(sec(a, "modelTurns").tokens).toBe(50);
    expect(sec(a, "toolResults").tokens).toBe(200);
    expect(a.top?.id).toBe("system");
    expect(a.estimated).toBe(true);
  });

  test("tool schemas, skills and memory are 'not recorded', never invented", () => {
    const a = attributeContext(full);
    for (const id of ["tools", "skills", "memory"]) {
      expect(sec(a, id).source).toBe("not-recorded");
      expect(sec(a, id).tokens).toBe(0);
      expect(sec(a, id).note).toBeTruthy();
    }
  });

  test("a rendered signal is carved out of the system prompt, not counted twice", () => {
    const [c] = build([
      call(1, 1, { systemPrompt: text(100) }),
    ]);
    const withSignal: CallInspection = { ...c!, signals: [{ id: "s", kind: "nudge", origin: "o", preview: "p", contentLen: 80, rendered: true }] };
    const a = attributeContext(withSignal);
    expect(sec(a, "guidance").tokens).toBe(20);
    expect(sec(a, "system").tokens).toBe(80);
    expect(a.total).toBe(100);
  });

  test("a system-role message does not double-count a recorded system prompt", () => {
    const [c] = build([call(1, 1, { systemPrompt: text(10), messages: [{ role: "system", content: text(10) }, { role: "user", content: text(5) }] })]);
    expect(attributeContext(c!).total).toBe(15);
  });

  test("an empty or partial call is all zeros, never NaN", () => {
    const [c] = build([ev(1, 1, { kind: "llm-exchange" })]);
    const a = attributeContext(c!, 8192);
    expect(a.total).toBe(0);
    expect(a.top).toBeUndefined();
    expect(a.windowShare).toBe(0);
    for (const s of a.sections) {
      expect(Number.isNaN(s.share)).toBe(false);
      expect(s.share).toBe(0);
    }
    expect(sec(a, "system").source).toBe("not-recorded");
    expect(sec(a, "history").source).toBe("not-recorded");
  });

  test("a clipped system prompt is flagged on its slice", () => {
    const [c] = build([call(1, 1, { systemPrompt: text(10), systemPromptTruncated: true })]);
    expect(sec(attributeContext(c!), "system").clipped).toBe(true);
    expect(sec(attributeContext(full), "system").clipped).toBe(false);
  });

  test("unknown or invalid window degrades to absolute tokens, never NaN", () => {
    for (const w of [undefined, 0, -5, Number.NaN]) {
      const a = attributeContext(full, w);
      expect(a.window).toBeUndefined();
      expect(a.windowShare).toBeUndefined();
      expect(a.used).toBe(750);
    }
    expect(attributeContext(full, 7500).windowShare).toBeCloseTo(0.1, 6);
  });

  test("the provider's reported input tokens drive the window share when recorded", () => {
    const [c] = build([call(1, 1, { systemPrompt: text(10), response: { content: "ok", tokensIn: 5000 } })]);
    const a = attributeContext(c!, 10_000);
    expect(a.usedSource).toBe("recorded");
    expect(a.used).toBe(5000);
    expect(a.windowShare).toBe(0.5);
    expect(a.total).toBe(10);
  });

  test("a recorded source replaces the estimate with no other change (adapter seam)", () => {
    const fake: RecordedContextSource = () => [
      { id: "system", tokens: 900 },
      { id: "tools", tokens: 600 },
    ];
    const a = attributeContext(full, 3000, fake);
    expect(a.estimated).toBe(false);
    expect(sec(a, "tools").source).toBe("recorded");
    expect(sec(a, "tools").tokens).toBe(600);
    expect(sec(a, "system").tokens).toBe(900);
    expect(sec(a, "history").source).toBe("not-recorded");
    expect(a.total).toBe(1500);
    expect(a.sections.reduce((n, s) => n + s.share, 0)).toBeCloseTo(1, 6);
    // a source with nothing for this call falls back to the estimate
    expect(attributeContext(full, 3000, () => undefined).estimated).toBe(true);
    expect(contextTimeline([full], 3000, fake).points[0]!.attribution.estimated).toBe(false);
  });

  test("estimateTokens is chars / 4, rounded up", () => {
    expect(estimateTokens(undefined)).toBe(0);
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcde")).toBe(2);
  });
});

describe("contextTimeline", () => {
  const calls = build([
    call(1, 1, { systemPrompt: text(100) }),
    ev(2, 1, { kind: "llm-exchange", purpose: "classify", requestKind: "completeStructured", systemPrompt: text(5000) }),
    call(3, 2, { systemPrompt: text(100), messages: [{ role: "tool", content: text(300) }] }),
    call(4, 3, { systemPrompt: text(100), messages: [{ role: "tool", content: text(300) }, { role: "user", content: text(100) }] }),
  ]);

  test("one point per main call; aux calls are left out", () => {
    const t = contextTimeline(calls, 1000);
    expect(t.points.map((p) => p.iteration)).toEqual([1, 2, 3]);
    expect(t.points.map((p) => p.attribution.total)).toEqual([100, 400, 500]);
    expect(t.window).toBe(1000);
    expect(t.scaleMax).toBe(1000);
  });

  test("without a window the scale is the biggest call", () => {
    const t = contextTimeline(calls);
    expect(t.window).toBeUndefined();
    expect(t.scaleMax).toBe(500);
  });

  test("an empty run is an empty timeline with a safe scale", () => {
    const t = contextTimeline([]);
    expect(t.points).toEqual([]);
    expect(t.scaleMax).toBe(1);
  });
});

describe("contextFindings", () => {
  const at = (tokens: number, window: number) => build([call(1, 1, { systemPrompt: text(tokens) })]);

  test("pressure boundary: 79% silent, 80% and 81% warn, 95% critical", () => {
    expect(contextFindings(at(790, 1000), 1000).filter((f) => f.rule === "pressure")).toEqual([]);
    const f80 = contextFindings(at(800, 1000), 1000).find((f) => f.rule === "pressure");
    expect(f80?.severity).toBe("warn");
    expect(contextFindings(at(810, 1000), 1000).find((f) => f.rule === "pressure")?.severity).toBe("warn");
    expect(contextFindings(at(950, 1000), 1000).find((f) => f.rule === "pressure")?.severity).toBe("critical");
  });

  test("pressure names the top contributor and the loop, and links to the call", () => {
    const f = contextFindings(at(900, 1000), 1000).find((x) => x.rule === "pressure")!;
    expect(f.message).toContain("90%");
    expect(f.message).toContain("system prompt");
    expect(f.callId).toBe(1);
  });

  test("no window, no pressure finding", () => {
    expect(contextFindings(at(100_000, 1000)).filter((f) => f.rule === "pressure")).toEqual([]);
  });

  test("identical repeated tool results are flagged with their cost", () => {
    const big = text(600);
    const calls = build([
      call(1, 1),
      ev(2, 1, { kind: "tool-call-start", toolName: "web-search", args: { q: "a" } }),
      ev(3, 1, { kind: "tool-call-end", toolName: "web-search", result: big, ok: true }),
      call(4, 2),
      ev(5, 2, { kind: "tool-call-start", toolName: "web-search", args: { q: "a" } }),
      ev(6, 2, { kind: "tool-call-end", toolName: "web-search", result: big, ok: true }),
      call(7, 3),
    ]);
    const f = contextFindings(calls).find((x) => x.rule === "duplicate-result")!;
    expect(f.message).toContain("web-search");
    expect(f.message).toContain("twice");
    expect(f.severity).toBe("info");
    expect(f.callId).toBe(4);
    // the repeat of a bigger result crosses into a warning
    const huge = text(1500);
    const warn = build([
      call(1, 1),
      ev(2, 1, { kind: "tool-call-end", toolName: "t", result: huge }),
      call(3, 2),
      ev(4, 2, { kind: "tool-call-end", toolName: "t", result: huge }),
    ]);
    expect(contextFindings(warn).find((x) => x.rule === "duplicate-result")?.severity).toBe("warn");
  });

  test("two different repeated results of one tool in one call get distinct finding ids (keyed list)", () => {
    const a = text(600);
    const b = "y".repeat(2400);
    const calls = build([
      call(1, 1),
      ev(2, 1, { kind: "tool-call-end", toolName: "file-read", result: a }),
      ev(3, 1, { kind: "tool-call-end", toolName: "file-read", result: b }),
      call(4, 2),
      ev(5, 2, { kind: "tool-call-end", toolName: "file-read", result: a }),
      ev(6, 2, { kind: "tool-call-end", toolName: "file-read", result: b }),
    ]);
    const ids = contextFindings(calls).filter((f) => f.rule === "duplicate-result").map((f) => f.id);
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2);
  });

  test("different results, tiny results and a lone result are not duplicates", () => {
    const calls = build([
      call(1, 1),
      ev(2, 1, { kind: "tool-call-end", toolName: "t", result: text(600) }),
      call(3, 2),
      ev(4, 2, { kind: "tool-call-end", toolName: "t", result: `${text(600)}!` }),
      ev(5, 2, { kind: "tool-call-end", toolName: "u", result: "ok" }),
      ev(6, 2, { kind: "tool-call-end", toolName: "u", result: "ok" }),
    ]);
    expect(contextFindings(calls).filter((f) => f.rule === "duplicate-result")).toEqual([]);
  });

  test("one tool result dominating the call is flagged; a small one is not", () => {
    const big = build([call(1, 1, { systemPrompt: text(200), messages: [{ role: "tool", content: text(3000) }] })]);
    const f = contextFindings(big).find((x) => x.rule === "dominant-result")!;
    expect(f.severity).toBe("warn");
    expect(f.message).toContain("94%");
    const small = build([call(1, 1, { systemPrompt: text(10), messages: [{ role: "tool", content: text(900) }] })]);
    expect(contextFindings(small).filter((x) => x.rule === "dominant-result")).toEqual([]);
  });

  test("a clipped system prompt is flagged once", () => {
    const calls = build([call(1, 1, { systemPrompt: text(10), systemPromptTruncated: true }), call(2, 2, { systemPrompt: text(10), systemPromptTruncated: true })]);
    const f = contextFindings(calls).filter((x) => x.rule === "clipped-prompt");
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe("info");
  });

  test("findings are ordered loudest first and empty input is empty", () => {
    const calls = build([call(1, 1, { systemPrompt: text(990), systemPromptTruncated: true })]);
    expect(contextFindings(calls, 1000).map((f) => f.rule)).toEqual(["pressure", "clipped-prompt"]);
    expect(contextFindings([])).toEqual([]);
  });
});

describe("contextWindowOf", () => {
  test("the latest ContextPressure's used + available is the window", () => {
    const e = (used: number, avail: number) => ({ type: "ContextPressure", ts: 0, payload: { tokensUsed: used, tokensAvailable: avail } });
    expect(contextWindowOf([e(100, 900), e(500, 7692)])).toBe(8192);
    expect(contextWindowOf([])).toBeUndefined();
    expect(contextWindowOf([{ type: "ContextPressure", ts: 0, payload: { tokensUsed: { total: 3 } } }])).toBeUndefined();
  });
});

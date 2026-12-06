import { describe, expect, test } from "bun:test";
import {
  attributeContext,
  contextFindings,
  contextTimeline,
  estimateContextTokens,
  recordedWindowOf,
  type ContextCall,
} from "../src/index.js";

const text = (tokens: number): string => "x".repeat(tokens * 4);
let seq = 0;
/** A main-lane call; `iteration` doubles as position. */
const call = (iteration: number, fields: Partial<ContextCall> = {}): ContextCall => ({ id: ++seq, position: iteration, iteration, lane: "main", ...fields });
const sec = (a: ReturnType<typeof attributeContext>, id: string) => a.sections.find((s) => s.id === id)!;

describe("attributeContext", () => {
  const full = call(1, {
    systemPrompt: text(400),
    toolSchemaNames: ["a", "b"],
    messages: [
      { role: "user", content: text(100) },
      { role: "assistant", content: text(50) },
      { role: "tool", content: text(200) },
    ],
  });

  test("sections sum to the total and shares sum to ~1", () => {
    const a = attributeContext(full);
    expect(a.total).toBe(750);
    expect(a.sections.reduce((n, s) => n + s.share, 0)).toBeCloseTo(1, 6);
    expect(sec(a, "system").tokens).toBe(400);
    expect(sec(a, "history").tokens).toBe(100);
    expect(sec(a, "modelTurns").tokens).toBe(50);
    expect(sec(a, "toolResults").tokens).toBe(200);
    expect(a.top?.id).toBe("system");
    expect(a.estimated).toBe(true);
    expect(a.basis).toBe("estimated");
  });

  test("tool schemas, skills and memory are 'not recorded', never invented", () => {
    const a = attributeContext(full);
    for (const id of ["tools", "skills", "memory"]) {
      expect(sec(a, id).source).toBe("not-recorded");
      expect(sec(a, id).tokens).toBe(0);
      expect(sec(a, id).note).toBeTruthy();
    }
  });

  test("a rendered guidance signal is carved out of the system prompt, not counted twice", () => {
    const a = attributeContext(call(1, { systemPrompt: text(100), guidanceChars: [80] }));
    expect(sec(a, "guidance").tokens).toBe(20);
    expect(sec(a, "system").tokens).toBe(80);
    expect(a.total).toBe(100);
  });

  test("a system-role message does not double-count a recorded system prompt, but counts when there is none", () => {
    const msgs = [{ role: "system", content: text(10) }, { role: "user", content: text(5) }];
    expect(attributeContext(call(1, { systemPrompt: text(10), messages: msgs })).total).toBe(15);
    expect(attributeContext(call(1, { messages: msgs })).total).toBe(15);
  });

  test("an empty call is all zeros, never NaN", () => {
    const a = attributeContext(call(1), 8192);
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

  test("a clipped system prompt or message is flagged on its slice", () => {
    expect(sec(attributeContext(call(1, { systemPrompt: text(10), systemPromptTruncated: true })), "system").clipped).toBe(true);
    expect(sec(attributeContext(full), "system").clipped).toBe(false);
    expect(sec(attributeContext(call(1, { messages: [{ role: "tool", content: "x", truncated: true }] })), "toolResults").clipped).toBe(true);
  });

  test("unknown or invalid window degrades to absolute tokens, never NaN", () => {
    for (const w of [undefined, 0, -5, Number.NaN]) {
      const a = attributeContext(full, w);
      expect(a.window).toBeUndefined();
      expect(a.windowShare).toBeUndefined();
      expect(a.used).toBe(750);
    }
    const a = attributeContext(full, 7500);
    expect(a.windowShare).toBeCloseTo(0.1, 6);
    expect(a.windowSource).toBe("inferred");
  });

  test("the provider's reported input tokens drive the window share when recorded", () => {
    const a = attributeContext(call(1, { systemPrompt: text(10), tokensIn: 5000 }), 10_000);
    expect(a.usedSource).toBe("recorded");
    expect(a.used).toBe(5000);
    expect(a.windowShare).toBe(0.5);
    expect(a.total).toBe(10);
  });

  test("a call's own recorded window beats the host's fallback", () => {
    const a = attributeContext(call(1, { systemPrompt: text(10), recordedWindow: { tokens: 1000, source: "provider" } }), 5000);
    expect(a.window).toBe(1000);
    expect(a.windowSource).toBe("provider");
  });

  test("cached input tokens pass through; absent stays undefined, not 0", () => {
    expect(attributeContext(call(1, { cacheReadTokensIn: 40 })).cachedIn).toBe(40);
    expect(attributeContext(call(1)).cachedIn).toBeUndefined();
  });

  test("recorded sections replace the estimate with no other change (exact-count seam)", () => {
    const a = attributeContext({ ...full, recordedSections: [{ id: "system", tokens: 900 }, { id: "tools", tokens: 600 }] }, 3000);
    expect(a.estimated).toBe(false);
    expect(a.basis).toBe("recorded");
    expect(sec(a, "tools").source).toBe("recorded");
    expect(sec(a, "tools").tokens).toBe(600);
    expect(sec(a, "system").tokens).toBe(900);
    expect(sec(a, "history").source).toBe("not-recorded");
    expect(a.total).toBe(1500);
    expect(a.sections.reduce((n, s) => n + s.share, 0)).toBeCloseTo(1, 6);
  });

  test("a mix of recorded and estimated slices is 'mixed'", () => {
    const a = attributeContext(call(1, { recordedSections: [{ id: "system", tokens: 100 }, { id: "history", tokens: 50, source: "estimated" }] }));
    expect(a.basis).toBe("mixed");
  });

  test("estimateContextTokens is chars / 4, rounded up", () => {
    expect(estimateContextTokens(undefined)).toBe(0);
    expect(estimateContextTokens("")).toBe(0);
    expect(estimateContextTokens("abcde")).toBe(2);
  });
});

describe("contextTimeline", () => {
  const calls = [
    call(1, { systemPrompt: text(100) }),
    call(1, { lane: "aux", systemPrompt: text(5000) }),
    call(2, { systemPrompt: text(100), messages: [{ role: "tool", content: text(300) }] }),
    call(3, { systemPrompt: text(100), messages: [{ role: "tool", content: text(300) }, { role: "user", content: text(100) }] }),
  ];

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

  test("the latest main call's recorded window beats the host's", () => {
    const withWindow = [...calls, call(4, { systemPrompt: text(10), recordedWindow: { tokens: 2000, source: "capability" } })];
    expect(recordedWindowOf(withWindow)?.tokens).toBe(2000);
    expect(contextTimeline(withWindow, 1000).window).toBe(2000);
    expect(recordedWindowOf(calls)).toBeUndefined();
  });

  test("an empty run is an empty timeline with a safe scale", () => {
    const t = contextTimeline([]);
    expect(t.points).toEqual([]);
    expect(t.scaleMax).toBe(1);
  });
});

describe("contextFindings", () => {
  const at = (tokens: number) => [call(1, { systemPrompt: text(tokens) })];
  const run = (name: string, resultText: string) => ({ name, resultText });

  test("pressure boundary: 79% silent, 80% and 81% warn, 95% critical", () => {
    expect(contextFindings(at(790), 1000).filter((f) => f.rule === "pressure")).toEqual([]);
    expect(contextFindings(at(800), 1000).find((f) => f.rule === "pressure")?.severity).toBe("warn");
    expect(contextFindings(at(810), 1000).find((f) => f.rule === "pressure")?.severity).toBe("warn");
    expect(contextFindings(at(950), 1000).find((f) => f.rule === "pressure")?.severity).toBe("critical");
  });

  test("pressure names the top contributor and the iteration, and links to the call", () => {
    const calls = at(900);
    const f = contextFindings(calls, 1000).find((x) => x.rule === "pressure")!;
    expect(f.message).toContain("90%");
    expect(f.message).toContain("system prompt");
    expect(f.message).toContain("Iteration 1");
    expect(f.callId).toBe(calls[0]!.id);
  });

  test("no window, no pressure finding", () => {
    expect(contextFindings(at(100_000)).filter((f) => f.rule === "pressure")).toEqual([]);
  });

  test("identical repeated tool results are flagged with their cost; a bigger repeat is a warning", () => {
    const big = text(600);
    const calls = [call(1, { toolRuns: [run("web-search", big)] }), call(2, { toolRuns: [run("web-search", big)] }), call(3)];
    const f = contextFindings(calls).find((x) => x.rule === "duplicate-result")!;
    expect(f.message).toContain("web-search");
    expect(f.message).toContain("twice");
    expect(f.severity).toBe("info");
    expect(f.callId).toBe(calls[1]!.id);
    const huge = text(1500);
    const warn = [call(1, { toolRuns: [run("t", huge)] }), call(2, { toolRuns: [run("t", huge)] })];
    expect(contextFindings(warn).find((x) => x.rule === "duplicate-result")?.severity).toBe("warn");
  });

  test("two different repeated results of one tool get distinct finding ids (keyed list)", () => {
    const a = text(600);
    const b = "y".repeat(2400);
    const calls = [call(1, { toolRuns: [run("file-read", a), run("file-read", b)] }), call(2, { toolRuns: [run("file-read", a), run("file-read", b)] })];
    const ids = contextFindings(calls).filter((f) => f.rule === "duplicate-result").map((f) => f.id);
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2);
  });

  test("different results, tiny results and a lone result are not duplicates", () => {
    const calls = [
      call(1, { toolRuns: [run("t", text(600))] }),
      call(2, { toolRuns: [run("t", `${text(600)}!`), run("u", "ok"), run("u", "ok")] }),
    ];
    expect(contextFindings(calls).filter((f) => f.rule === "duplicate-result")).toEqual([]);
  });

  test("aux-lane repeats are not counted", () => {
    const big = text(600);
    const calls = [call(1, { lane: "aux", toolRuns: [run("t", big)] }), call(2, { lane: "aux", toolRuns: [run("t", big)] })];
    expect(contextFindings(calls)).toEqual([]);
  });

  test("one tool result dominating the call is flagged; a small one is not", () => {
    const big = [call(1, { systemPrompt: text(200), messages: [{ role: "tool", content: text(3000) }] })];
    const f = contextFindings(big).find((x) => x.rule === "dominant-result")!;
    expect(f.severity).toBe("warn");
    expect(f.message).toContain("94%");
    const small = [call(1, { systemPrompt: text(10), messages: [{ role: "tool", content: text(900) }] })];
    expect(contextFindings(small).filter((x) => x.rule === "dominant-result")).toEqual([]);
  });

  test("a clipped system prompt is flagged once", () => {
    const f = contextFindings([call(1, { systemPrompt: text(10), systemPromptTruncated: true }), call(2, { systemPrompt: text(10), systemPromptTruncated: true })]).filter((x) => x.rule === "clipped-prompt");
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe("info");
  });

  test("a recorded guessed (estimated) window is not used as the window: no share, no pressure alarm", () => {
    const calls = [call(1, { systemPrompt: text(980), recordedWindow: { tokens: 1000, source: "estimated" } })];
    const a = attributeContext(calls[0]!);
    expect(a.window).toBeUndefined();
    expect(a.windowShare).toBeUndefined();
    expect(recordedWindowOf(calls)).toBeUndefined();
    expect(contextTimeline(calls).window).toBeUndefined();
    expect(contextFindings(calls).filter((x) => x.rule === "pressure")).toEqual([]);
    // A confirmed window the host supplies still applies, labelled inferred.
    expect(attributeContext(calls[0]!, 2000)).toMatchObject({ window: 2000, windowSource: "inferred" });
  });

  test("findings are ordered loudest first and empty input is empty", () => {
    expect(contextFindings([call(1, { systemPrompt: text(990), systemPromptTruncated: true })], 1000).map((f) => f.rule)).toEqual(["pressure", "clipped-prompt"]);
    expect(contextFindings([])).toEqual([]);
  });
});

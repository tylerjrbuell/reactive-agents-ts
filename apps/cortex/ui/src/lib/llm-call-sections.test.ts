import { describe, expect, test } from "bun:test";
import type { TraceEvent } from "@reactive-agents/trace";
import { buildCallInspections, type TracedEvent } from "./llm-call-inspection.js";
import { INSPECTOR_SECTIONS, applicableSections, sectionSummary } from "./llm-call-sections.js";

const ev = (seq: number, iteration: number, fields: Record<string, unknown>): TracedEvent => ({
  seq,
  iteration,
  event: { runId: "r", timestamp: seq, iter: iteration, seq, ...fields } as unknown as TraceEvent,
});

const bare = () => {
  const [c] = buildCallInspections([ev(1, 1, { kind: "llm-exchange" })]);
  if (!c) throw new Error("no call");
  return c;
};

describe("inspector section registry", () => {
  test("ids are unique and every section has a title", () => {
    const ids = INSPECTOR_SECTIONS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of INSPECTOR_SECTIONS) expect(s.title.length).toBeGreaterThan(0);
  });

  test("the context window section applies to every call and summarises the biggest share, marked estimated", () => {
    const ctx = INSPECTOR_SECTIONS.find((s) => s.id === "context");
    expect(ctx?.title).toBe("Context window");
    expect(applicableSections(INSPECTOR_SECTIONS, bare()).map((s) => s.id)).toContain("context");
    expect(ctx && sectionSummary(ctx, bare(), null)).toBe("not recorded");
    const [c] = buildCallInspections([ev(1, 1, { kind: "llm-exchange", systemPrompt: "x".repeat(400) })]);
    expect(ctx && c && sectionSummary(ctx, c, null)).toBe("100 tokens (estimated), mostly system prompt 100%");
  });

  test("a section whose `applies` is false is hidden", () => {
    const ids = applicableSections(INSPECTOR_SECTIONS, bare()).map((s) => s.id);
    expect(ids).not.toContain("signals");
    expect(ids).not.toContain("executed");
    // The diagnostic core stays, even on a partial trace (it renders "not recorded").
    expect(ids).toContain("tools");
    expect(ids).toContain("prompt");
    expect(ids).toContain("response");
  });

  test("signals and executed-tool sections appear when the call has them", () => {
    const calls = buildCallInspections([
      ev(1, 1, { kind: "harness-signal-injected", signalKind: "nudge", origin: "o", contentPreview: "p", contentLen: 1 }),
      ev(2, 1, { kind: "llm-exchange" }),
      ev(3, 1, { kind: "tool-call-start", toolName: "t" }),
    ]);
    const ids = applicableSections(INSPECTOR_SECTIONS, calls[0] ?? bare()).map((s) => s.id);
    expect(ids).toContain("signals");
    expect(ids).toContain("executed");
  });

  test("the allocation section only applies when the loop recorded an allocation, and summarises spend against budget", () => {
    const alloc = INSPECTOR_SECTIONS.find((s) => s.id === "allocation");
    expect(alloc?.title).toBe("Tool schema allocation");
    expect(applicableSections(INSPECTOR_SECTIONS, bare()).map((s) => s.id)).not.toContain("allocation");
    const [c] = buildCallInspections([
      ev(1, 1, { kind: "tool-surface-resolved", visible: [], callable: [], reasons: [], allocation: { mode: "auto", spent: 4600, budget: 4000, overrun: 600, entries: [{ tool: "a", presentation: "full", reason: "pinned", tokens: 4600 }] } }),
      ev(2, 1, { kind: "llm-exchange" }),
    ]);
    expect(c && applicableSections(INSPECTOR_SECTIONS, c).map((s) => s.id)).toContain("allocation");
    expect(alloc && c && sectionSummary(alloc, c, null)).toBe("4.6k / 4.0k tokens, over by 600: 1 full, 0 compact, 0 index");
  });

  test("applicableSections works over any registry shape (open for extension)", () => {
    const extra = [{ id: "cost", applies: () => true }, { id: "entropy", applies: () => false }];
    expect(applicableSections(extra, bare()).map((s) => s.id)).toEqual(["cost"]);
  });

  test("summaries say 'not recorded' instead of throwing", () => {
    const c = bare();
    for (const s of INSPECTOR_SECTIONS) expect(() => sectionSummary(s, c, null)).not.toThrow();
    const prompt = INSPECTOR_SECTIONS.find((s) => s.id === "prompt");
    if (!prompt) throw new Error("no prompt section");
    expect(sectionSummary(prompt, c, null)).toBe("not recorded");
  });

  test("executed-tool section excludes replaced calls from failed count and reports them as replaced", () => {
    const [c] = buildCallInspections([
      ev(1, 1, { kind: "llm-exchange" }),
      ev(2, 1, { kind: "tool-call-start", toolName: "todo" }),
      ev(3, 1, { kind: "tool-call-end", toolName: "todo", ok: false, replaced: "tool-policy", durationMs: 0, error: "not run" }),
      ev(4, 1, { kind: "tool-call-start", toolName: "web-search" }),
      ev(5, 1, { kind: "tool-call-end", toolName: "web-search", ok: true, durationMs: 50 }),
    ]);
    const exec = INSPECTOR_SECTIONS.find((s) => s.id === "executed");
    expect(c?.toolRuns[0]?.replaced).toBe("tool-policy");
    expect(exec && c && sectionSummary(exec, c, null)).toBe("2 calls, 1 replaced");
  });
});

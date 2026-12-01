/** Builder joins and attribution over recorded per-call data (hand-built from the documented event shape). */
import { describe, expect, test } from "bun:test";
import type { TraceEvent } from "@reactive-agents/trace";
import { attributeContext, contextTimeline, recordedWindowOf } from "./context-attribution.js";
import { buildCallInspections, type TracedEvent } from "./llm-call-inspection.js";
import { isAux } from "./stores/timeline-filter.js";

const ev = (seq: number, iteration: number, fields: Record<string, unknown>): TracedEvent => ({
  seq,
  iteration,
  event: { runId: "r", timestamp: seq, iter: iteration, seq, ...fields } as unknown as TraceEvent,
});
const llm = (seq: number, iteration: number, callId: string | undefined, over: Record<string, unknown> = {}): TracedEvent =>
  ev(seq, iteration, {
    kind: "llm-exchange",
    model: "m",
    requestKind: "stream",
    systemPrompt: "You are an agent.",
    messages: [{ role: "user", content: "hello world" }],
    toolSchemaNames: [],
    purpose: "think",
    ...(callId ? { callId } : {}),
    response: { content: "ok", tokensIn: 1000, tokensOut: 5, cacheReadTokensIn: 250 },
    ...over,
  });

const sections = [
  { section: "persona", chars: 400, tokens: 100, tokenSource: "estimate" },
  { section: "history", chars: 1200, tokens: 300, tokenSource: "estimate" },
  { section: "tool-results", chars: 400, tokens: 100, tokenSource: "estimate" },
];
const tools = [{ name: "web-search", wireChars: 800 }];
const bodies = [{ name: "web-search", schema: { type: "object" } }];

describe("attributeContext over recorded sections", () => {
  const [call] = buildCallInspections([
    llm(1, 1, "c1", { context: { sections }, toolSchemas: { hash: "h", tools, bodies }, contextWindow: { tokens: 8000, source: "provider" } }),
  ]);

  test("slices are recorded, apportioned to tokensIn, and carry the tool-schema slice", () => {
    const a = attributeContext(call!, 4096);
    expect(a.basis).toBe("recorded");
    expect(a.estimated).toBe(false);
    expect(a.sections.filter((s) => s.source === "recorded").length).toBeGreaterThan(3);
    expect(Math.abs(a.total - 1000)).toBeLessThanOrEqual(3);
    const tools_ = a.sections.find((s) => s.id === "tools");
    expect(tools_?.source).toBe("recorded");
    expect(tools_?.tokens).toBe(Math.round((200 / 700) * 1000));
  });

  test("the recorded contextWindow beats the window the host inferred, and says where it came from", () => {
    const a = attributeContext(call!, 4096);
    expect(a.window).toBe(8000);
    expect(a.windowSource).toBe("provider");
    expect(a.windowShare).toBeCloseTo(1000 / 8000);
    expect(contextTimeline([call!], 4096).window).toBe(8000);
    expect(recordedWindowOf([call!])).toEqual({ tokens: 8000, source: "provider" });
  });

  test("cached input tokens come through; a call that reports none stays undefined, not 0", () => {
    expect(attributeContext(call!).cachedIn).toBe(250);
    const [noCache] = buildCallInspections([llm(1, 1, "c", { response: { content: "", tokensIn: 10 } })]);
    expect(attributeContext(noCache!).cachedIn).toBeUndefined();
  });

  test("an unknown section kind shows as Other and shares still sum to 1", () => {
    const [c] = buildCallInspections([llm(1, 1, "c", { context: { sections: [...sections, { section: "future-kind", chars: 40, tokens: 100, tokenSource: "estimate" }] } })]);
    const a = attributeContext(c!);
    expect(a.sections.find((s) => s.id === "other")?.tokens).toBeGreaterThan(0);
    expect(a.sections.reduce((n, s) => n + s.share, 0)).toBeCloseTo(1);
  });

  test("without a provider count, estimate-sourced slices say estimated and the badge basis is estimated", () => {
    const [c] = buildCallInspections([llm(1, 1, "c", { context: { sections }, response: { content: "" } })]);
    const a = attributeContext(c!);
    expect(a.basis).toBe("estimated");
    expect(a.usedSource).toBe("estimated");
  });

  test("a call with tokenizer and estimate sections and no provider count is mixed", () => {
    const [c] = buildCallInspections([llm(1, 1, "c", { context: { sections: [{ section: "persona", chars: 8, tokens: 2, tokenSource: "tokenizer" }, { section: "history", chars: 80, tokens: 20, tokenSource: "estimate" }] }, response: { content: "" } })]);
    expect(attributeContext(c!).basis).toBe("mixed");
  });

  test("an explicit RecordedContextSource still wins", () => {
    const a = attributeContext(call!, undefined, () => [{ id: "memory", tokens: 7 }]);
    expect(a.sections.find((s) => s.id === "memory")?.tokens).toBe(7);
  });
});

describe("old trace: no recorded fields", () => {
  test("estimates exactly as before, with no recorded data on the call", () => {
    const [c] = buildCallInspections([llm(1, 1, undefined, { purpose: undefined })]);
    expect(c?.recorded).toBeUndefined();
    const a = attributeContext(c!, 4096);
    expect(a.estimated).toBe(true);
    expect(a.basis).toBe("estimated");
    expect(a.window).toBe(4096);
    expect(a.windowSource).toBe("inferred");
    expect(a.sections.map((s) => s.id)).not.toContain("other");
  });
});

describe("callId joins", () => {
  test("two calls in one loop: tool runs and rendered signals attach to the call named by the recorded id", () => {
    const calls = buildCallInspections([
      llm(1, 1, "A"),
      llm(2, 1, "B"),
      ev(3, 1, { kind: "tool-call-start", toolName: "web-search", args: { q: 1 }, llmCallId: "A" }),
      ev(4, 1, { kind: "tool-call-end", toolName: "web-search", result: "r", ok: true, llmCallId: "A" }),
      ev(5, 1, { kind: "harness-signal-injected", signalKind: "nudge", origin: "o", contentPreview: "p", contentLen: 1, signalId: "s1" }),
      ev(6, 1, { kind: "signal-rendered", signalId: "s1", renderedInIter: 1, renderedSection: "guidance", llmCallId: "B" }),
    ]);
    expect(calls[0]?.toolRuns.map((r) => r.name)).toEqual(["web-search"]);
    expect(calls[1]?.toolRuns).toHaveLength(0);
    expect(calls[0]?.signals).toHaveLength(0);
    expect(calls[1]?.signals.map((s) => s.id)).toEqual(["s1"]);
  });

  test("without ids the heuristics still apply (latest main call before the tool; first main call of the render loop)", () => {
    const calls = buildCallInspections([
      llm(1, 1, undefined),
      llm(2, 1, undefined),
      ev(3, 1, { kind: "tool-call-start", toolName: "t", args: {} }),
      ev(4, 1, { kind: "harness-signal-injected", signalKind: "nudge", origin: "o", contentPreview: "p", contentLen: 1, signalId: "s1" }),
      ev(5, 1, { kind: "signal-rendered", signalId: "s1", renderedInIter: 1, renderedSection: "guidance" }),
    ]);
    expect(calls[1]?.toolRuns).toHaveLength(1);
    expect(calls[0]?.signals).toHaveLength(1);
  });

  test("an unknown llmCallId falls back to the heuristic instead of dropping the run", () => {
    const calls = buildCallInspections([llm(1, 1, "A"), ev(2, 1, { kind: "tool-call-start", toolName: "t", args: {}, llmCallId: "gone" })]);
    expect(calls[0]?.toolRuns).toHaveLength(1);
  });
});

describe("purpose-based lane", () => {
  const sniffed = { systemPrompt: "You are a tool classifier. Respond with only valid JSON." };

  test("a recorded think purpose is main even if the prompt looks like a classifier; classify is aux", () => {
    const calls = buildCallInspections([llm(1, 1, "a", { ...sniffed, purpose: "think" }), llm(2, 1, "b", { purpose: "classify" })]);
    expect(calls.map((c) => c.lane)).toEqual(["main", "aux"]);
    expect(isAux(llm(1, 1, "a", { ...sniffed, purpose: "think" }).event)).toBe(false);
    expect(isAux(llm(2, 1, "b", { purpose: "classify" }).event)).toBe(true);
  });

  test("with no recorded purpose, prompt sniffing still decides", () => {
    const calls = buildCallInspections([llm(1, 1, undefined, { ...sniffed, purpose: undefined }), llm(2, 1, undefined, { purpose: undefined })]);
    expect(calls.map((c) => c.lane)).toEqual(["aux", "main"]);
  });
});

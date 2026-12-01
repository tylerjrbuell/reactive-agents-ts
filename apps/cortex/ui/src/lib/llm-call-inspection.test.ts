import { describe, expect, test } from "bun:test";
import type { TraceEvent } from "@reactive-agents/trace";
import {
  buildCallInspections,
  diffCalls,
  loopCallIds,
  previousComparable,
  tracedEventsOf,
  type TracedEvent,
} from "./llm-call-inspection.js";
import type { TimelineGroup } from "./stores/timeline-store.js";

/** A traced event from loose fields; the tests drive the builder with the shapes the trace really carries. */
const ev = (seq: number, iteration: number, fields: Record<string, unknown>): TracedEvent => ({
  seq,
  iteration,
  event: { runId: "r1", timestamp: 1000 + seq, iter: iteration, seq, ...fields } as unknown as TraceEvent,
});

const llm = (seq: number, iteration: number, over: Record<string, unknown> = {}): TracedEvent =>
  ev(seq, iteration, {
    kind: "llm-exchange",
    provider: "anthropic",
    model: "claude-x",
    requestKind: "stream",
    systemPrompt: "You are an agent.\nUse tools.",
    messages: [{ role: "user", content: "do the thing" }],
    toolSchemaNames: ["web-search", "final-answer"],
    purpose: "think",
    temperature: 0.2,
    maxTokens: 2048,
    response: {
      content: "I will search.",
      toolCalls: [{ name: "web-search", arguments: { q: "x" } }],
      stopReason: "tool_use",
      tokensIn: 900,
      tokensOut: 40,
      cacheReadTokensIn: 300,
      costUsd: 0.002,
      durationMs: 850,
    },
    ...over,
  });

describe("buildCallInspections", () => {
  test("a single call carries every recorded field", () => {
    const [c] = buildCallInspections([llm(3, 1)]);
    expect(c).toBeDefined();
    expect(c?.id).toBe(3);
    expect(c?.position).toBe(1);
    expect(c?.iteration).toBe(1);
    expect(c?.lane).toBe("main");
    expect(c?.purpose).toBe("think");
    expect(c?.model).toBe("claude-x");
    expect(c?.provider).toBe("anthropic");
    expect(c?.temperature).toBe(0.2);
    expect(c?.maxTokens).toBe(2048);
    expect(c?.systemPrompt).toBe("You are an agent.\nUse tools.");
    expect(c?.toolSchemaNames).toEqual(["web-search", "final-answer"]);
    expect(c?.messages?.[0]).toMatchObject({ role: "user", content: "do the thing", truncated: false });
    expect(c?.response?.content).toBe("I will search.");
    expect(c?.response?.toolCalls).toEqual([{ name: "web-search", argsText: JSON.stringify({ q: "x" }, null, 2) }]);
    expect(c?.response?.stopReason).toBe("tool_use");
    expect(c?.usage).toMatchObject({ tokensIn: 900, tokensOut: 40, cacheReadTokensIn: 300, costUsd: 0.002, durationMs: 850 });
    expect(c?.signals).toEqual([]);
    expect(c?.toolSurface).toBeUndefined();
  });

  test("links injected signals (via signal-rendered), the tool surface and the tools the call ran", () => {
    const calls = buildCallInspections([
      llm(1, 1),
      ev(2, 1, { kind: "harness-signal-injected", signalKind: "nudge", origin: "think-guards.ts:213", contentPreview: "Use the notion tool, not the web", contentLen: 33, signalId: "sig-1-1", targetTool: "notion-search" }),
      ev(3, 2, { kind: "tool-surface-resolved", visible: ["notion-search", "final-answer"], callable: ["notion-search"], reasons: [{ tool: "notion-search", reason: "pinned" }] }),
      ev(4, 2, { kind: "signal-rendered", signalId: "sig-1-1", renderedInIter: 2, renderedSection: "guidance" }),
      ev(5, 2, { kind: "signal-effect", signalId: "sig-1-1", response: "remediated" }),
      llm(6, 2, { toolSchemaNames: ["notion-search", "final-answer"] }),
      ev(7, 2, { kind: "tool-call-start", toolName: "notion-search", args: { query: "plan" } }),
      ev(8, 2, { kind: "tool-call-end", toolName: "notion-search", ok: true, durationMs: 120, result: "3 hits" }),
    ]);
    expect(calls).toHaveLength(2);
    const [first, second] = calls;
    expect(first?.signals).toEqual([]);
    expect(first?.toolRuns).toEqual([]);
    expect(second?.signals).toHaveLength(1);
    expect(second?.signals[0]).toMatchObject({
      id: "sig-1-1",
      kind: "nudge",
      origin: "think-guards.ts:213",
      targetTool: "notion-search",
      rendered: true,
      renderedSection: "guidance",
      effect: "remediated",
    });
    expect(second?.toolSurface).toEqual({
      visible: ["notion-search", "final-answer"],
      callable: ["notion-search"],
      reasons: [{ tool: "notion-search", reason: "pinned" }],
    });
    expect(second?.toolRuns).toHaveLength(1);
    expect(second?.toolRuns[0]).toMatchObject({ name: "notion-search", ok: true, durationMs: 120, resultText: "3 hits" });
  });

  test("the tool surface carries the recorded allocation; an old trace has none", () => {
    const allocation = { mode: "auto", spent: 300, budget: 4000, overrun: 0, entries: [{ tool: "a", presentation: "compact", reason: "ranked", tokens: 300 }] };
    const calls = buildCallInspections([
      ev(1, 1, { kind: "tool-surface-resolved", visible: ["a"], callable: ["a"], reasons: [], allocation }),
      llm(2, 1),
      ev(3, 2, { kind: "tool-surface-resolved", visible: ["a"], callable: ["a"], reasons: [] }),
      llm(4, 2),
    ]);
    expect(calls[0]?.toolSurface?.allocation).toMatchObject({ spent: 300, budget: 4000, counts: { compact: 1, full: 0, index: 0 } });
    expect(calls[1]?.toolSurface?.allocation).toBeUndefined();
    expect(Object.keys(calls[1]?.toolSurface ?? {})).not.toContain("allocation");
  });

  test("a signal without a render record attaches to the next main call after it was injected", () => {
    const calls = buildCallInspections([
      llm(1, 1),
      ev(2, 1, { kind: "harness-signal-injected", signalKind: "redirect", origin: "x:1", contentPreview: "p", contentLen: 1 }),
      llm(3, 2),
    ]);
    expect(calls[0]?.signals).toEqual([]);
    expect(calls[1]?.signals[0]).toMatchObject({ kind: "redirect", rendered: false });
  });

  test("partial and old traces never throw; missing fields stay undefined", () => {
    const calls = buildCallInspections([ev(1, 1, { kind: "llm-exchange" }), ev(2, 1, { kind: "llm-exchange", response: {}, messages: "bad", toolSchemaNames: null })]);
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.systemPrompt).toBeUndefined();
      expect(c.toolSchemaNames).toBeUndefined();
      expect(c.messages).toBeUndefined();
      expect(c.purpose).toBeUndefined();
      expect(c.usage.tokensIn).toBeUndefined();
      expect(c.signals).toEqual([]);
    }
    expect(calls[1]?.response).toBeDefined();
    expect(calls[0]?.response).toBeUndefined();
  });

  test("a 20k-char system prompt is kept whole (the view bounds it), flagged truncated only when the trace says so", () => {
    const big = "line\n".repeat(4000);
    const [c] = buildCallInspections([llm(1, 1, { systemPrompt: big, systemPromptTruncated: true })]);
    expect(c?.systemPrompt?.length).toBe(big.length);
    expect(c?.systemPromptTruncated).toBe(true);
  });

  test("a classifier exchange is an aux lane call", () => {
    const [c] = buildCallInspections([llm(1, 1, { systemPrompt: "You are a tool classifier.", purpose: "classify" })]);
    expect(c?.lane).toBe("aux");
  });

  test("a failed exchange keeps the provider error", () => {
    const [c] = buildCallInspections([llm(1, 1, { response: { content: "", stopReason: "error", error: { class: "RateLimit", message: "429" } } })]);
    expect(c?.response?.error).toEqual({ class: "RateLimit", message: "429" });
  });
});

describe("diffCalls", () => {
  const two = (a: Record<string, unknown>, b: Record<string, unknown>, extra: TracedEvent[] = []) => {
    const calls = buildCallInspections([llm(1, 1, a), ...extra, llm(10, 2, b)]);
    return { prev: calls[0], next: calls[1] };
  };

  test("the first call has nothing to compare against", () => {
    const [c] = buildCallInspections([llm(1, 1)]);
    if (!c) throw new Error("no call");
    const d = diffCalls(undefined, c);
    expect(d.comparedTo).toBeNull();
    expect(d.changed).toBe(false);
    expect(d.systemPrompt.status).toBe("first");
  });

  test("identical calls are unchanged", () => {
    const { prev, next } = two({}, {});
    if (!prev || !next) throw new Error("missing");
    const d = diffCalls(prev, next);
    expect(d.comparedTo).toBe(1);
    expect(d.changed).toBe(false);
    expect(d.systemPrompt.status).toBe("unchanged");
    expect(d.toolsAdded).toEqual([]);
    expect(d.toolsRemoved).toEqual([]);
  });

  test("reports added and removed tool names", () => {
    const { prev, next } = two({ toolSchemaNames: ["a", "b"] }, { toolSchemaNames: ["b", "c"] });
    if (!prev || !next) throw new Error("missing");
    const d = diffCalls(prev, next);
    expect(d.toolsAdded).toEqual(["c"]);
    expect(d.toolsRemoved).toEqual(["a"]);
    expect(d.changed).toBe(true);
  });

  test("reports added and removed system prompt lines", () => {
    const { prev, next } = two({ systemPrompt: "one\ntwo" }, { systemPrompt: "one\nthree\nGuidance: use notion" });
    if (!prev || !next) throw new Error("missing");
    const d = diffCalls(prev, next);
    expect(d.systemPrompt.status).toBe("changed");
    expect(d.systemPrompt.added).toEqual(["three", "Guidance: use notion"]);
    expect(d.systemPrompt.removed).toEqual(["two"]);
  });

  test("an unrecorded prompt on either side is unknown, not changed", () => {
    const { prev, next } = two({ systemPrompt: undefined }, {});
    if (!prev || !next) throw new Error("missing");
    expect(diffCalls(prev, next).systemPrompt.status).toBe("unknown");
  });

  test("unrecorded tool names are not compared", () => {
    const { prev, next } = two({ toolSchemaNames: undefined }, { toolSchemaNames: ["a"] });
    if (!prev || !next) throw new Error("missing");
    const d = diffCalls(prev, next);
    expect(d.toolsKnown).toBe(false);
    expect(d.toolsAdded).toEqual([]);
  });

  test("reports signals that are new on this call", () => {
    const { prev, next } = two({}, {}, [
      ev(5, 1, { kind: "harness-signal-injected", signalKind: "nudge", origin: "o", contentPreview: "hint", contentLen: 4, signalId: "s1" }),
    ]);
    if (!prev || !next) throw new Error("missing");
    const d = diffCalls(prev, next);
    expect(d.signalsNew.map((s) => s.id)).toEqual(["s1"]);
    expect(d.changed).toBe(true);
  });

  test("reports a model change", () => {
    const { prev, next } = two({ model: "a" }, { model: "b" });
    if (!prev || !next) throw new Error("missing");
    expect(diffCalls(prev, next).modelChanged).toBe(true);
  });
});

describe("navigation helpers", () => {
  const events = [
    llm(1, 1),
    llm(2, 1, { systemPrompt: "tool classifier", purpose: "classify" }),
    llm(3, 2),
    llm(4, 2, { systemPrompt: "tool classifier", purpose: "classify" }),
    llm(5, 3),
  ];
  const calls = buildCallInspections(events);

  test("previousComparable skips calls from the other lane", () => {
    expect(previousComparable(calls, 2)?.id).toBe(1);
    expect(previousComparable(calls, 3)?.id).toBe(2);
    expect(previousComparable(calls, 4)?.id).toBe(3);
    expect(previousComparable(calls, 0)).toBeUndefined();
  });

  test("loopCallIds maps each loop to its first main call and skips aux and non-call rows", () => {
    const row = (seq: number, iteration: number, category: "llm" | "aux" | "tool", kind = "llm-exchange"): TimelineGroup["rows"][number] => ({ id: String(seq), seq, ts: 0, iteration, category, kind, title: "t" });
    const groups: TimelineGroup[] = [
      { iteration: 1, rows: [row(2, 1, "aux"), row(5, 1, "llm"), row(3, 1, "llm"), row(4, 1, "tool", "tool-call-start")] },
      { iteration: 2, rows: [row(9, 2, "aux")] },
      { iteration: 3, rows: [row(12, 3, "llm")] },
    ];
    expect([...loopCallIds(groups)].sort((a, b) => a[0] - b[0])).toEqual([[1, 3], [3, 12]]);
  });
});

describe("tracedEventsOf", () => {
  test("flattens timeline rows that carry a trace, in seq order, and drops reasoning rows", () => {
    const trace = (seq: number) => ({ kind: "llm-exchange", seq } as unknown as TraceEvent);
    const groups: TimelineGroup[] = [
      { iteration: 2, rows: [{ id: "9", seq: 9, ts: 0, iteration: 2, category: "llm", kind: "llm-exchange", title: "t", trace: trace(9) }] },
      {
        iteration: 1,
        rows: [
          { id: "1", seq: 1, ts: 0, iteration: 1, category: "reasoning", kind: "reasoning-thought", title: "t" },
          { id: "4", seq: 4, ts: 0, iteration: 1, category: "llm", kind: "llm-exchange", title: "t", trace: trace(4) },
        ],
      },
    ];
    expect(tracedEventsOf(groups).map((t) => [t.seq, t.iteration])).toEqual([[4, 1], [9, 2]]);
  });
});

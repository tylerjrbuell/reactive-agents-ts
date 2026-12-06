// Run: bun test packages/trace/tests/context-attribution.test.ts --timeout 15000
/**
 * Context economy fields (2026-12-01, context economy system map G1-G3).
 *
 * Every field is additive optional: traces recorded before it still load and
 * read; `toTraceEvent` carries well-formed values and drops malformed ones;
 * the readers never turn "not reported" into 0.
 */
import { describe, it, expect } from "bun:test";
import type { AgentEvent } from "@reactive-agents/core";
import { isTraceEvent, type LLMExchangeEvent, type TraceEvent } from "../src/events.js";
import { toTraceEvent } from "../src/normalize.js";
import { parseTrace } from "../src/replay.js";
import {
  apportionSectionTokens,
  cachedInputTokens,
  cachedShareByToolSurfaceChange,
  exchangeByCallId,
  exchangePurpose,
  resolveToolSchemaBodies,
  type ContextAttribution,
  type ToolSchemaManifest,
} from "../src/context-attribution.js";

const OLD_EXCHANGE = {
  runId: "run-1",
  timestamp: 1000,
  iter: 0,
  seq: 4,
  kind: "llm-exchange",
  provider: "ollama",
  model: "qwen3:4b",
  requestKind: "stream",
  systemPrompt: "sys",
  messages: [{ role: "user", content: "task" }],
  toolSchemaNames: ["web-search"],
  response: { content: "ok", tokensIn: 1200, tokensOut: 40 },
} as const;

const context: ContextAttribution = {
  sections: [
    { section: "persona", chars: 400, tokens: 100, tokenSource: "estimate" },
    { section: "history", chars: 1200, tokens: 300, tokenSource: "estimate", items: 3 },
  ],
  changes: [{ change: "compressed", section: "tool-results", ref: "r1", tool: "web-search", charsBefore: 9000, charsAfter: 1200 }],
};

const manifest: ToolSchemaManifest = {
  hash: "h-a",
  tools: [{ name: "web-search", wireChars: 2400 }],
  bodies: [{ name: "web-search", schema: { type: "object" } }],
};

const bus = (extra: Record<string, unknown>): AgentEvent =>
  ({
    _tag: "LLMExchangeEmitted",
    taskId: "run-1",
    timestamp: 1000,
    iteration: 0,
    provider: "ollama",
    model: "qwen3:4b",
    requestKind: "stream",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "task" }],
    toolSchemaNames: ["web-search"],
    response: { content: "ok", tokensIn: 1200, tokensOut: 40 },
    ...extra,
  }) as AgentEvent;

const asExchange = (e: TraceEvent | null): LLMExchangeEvent => {
  if (e === null || e.kind !== "llm-exchange") throw new Error("expected llm-exchange");
  return e;
};

describe("context attribution back-compat", () => {
  it("an exchange recorded before the fields existed still parses and reads", () => {
    const trace = parseTrace(JSON.stringify(OLD_EXCHANGE));
    expect(trace.events).toHaveLength(1);
    const ex = asExchange(trace.events[0] ?? null);
    expect(exchangePurpose(ex)).toBe("unknown");
    expect(cachedInputTokens(ex)).toBeUndefined();
    expect(apportionSectionTokens(ex)).toBeUndefined();
    expect(ex.callId).toBeUndefined();
  }, 15000);

  it("a new exchange carrying every field passes isTraceEvent", () => {
    expect(
      isTraceEvent({ ...OLD_EXCHANGE, callId: "c1", contextWindow: { tokens: 32768, source: "provider" }, toolSchemas: manifest, context }),
    ).toBe(true);
  }, 15000);
});

describe("tool surface fields (toolIndex, toolSurfaceChange)", () => {
  it("carries both from the event; an exchange without them stays free of the keys", () => {
    const withBoth = asExchange(toTraceEvent(bus({ toolIndex: "idx", toolSurfaceChange: { trigger: "mcp-load", added: ["a"] } }), 4));
    expect(withBoth.toolIndex).toBe("idx");
    expect(withBoth.toolSurfaceChange).toEqual({ trigger: "mcp-load", added: ["a"] });
    const without = asExchange(toTraceEvent(bus({}), 4));
    expect("toolIndex" in without).toBe(false);
    expect("toolSurfaceChange" in without).toBe(false);
  }, 15000);

  it("drops a malformed change and an empty index", () => {
    const ev = asExchange(toTraceEvent(bus({ toolIndex: "", toolSurfaceChange: { trigger: "bogus" } }), 4));
    expect("toolIndex" in ev).toBe(false);
    expect("toolSurfaceChange" in ev).toBe(false);
  }, 15000);

  it("cachedShareByToolSurfaceChange buckets none and a trigger", () => {
    const events = [
      toTraceEvent(bus({ response: { content: "", tokensIn: 100, cacheReadTokensIn: 80 } }), 1),
      toTraceEvent(bus({ toolSurfaceChange: { trigger: "mcp-drop" }, response: { content: "", tokensIn: 100, cacheReadTokensIn: 0 } }), 2),
    ].filter((e): e is TraceEvent => e !== null);
    const out = cachedShareByToolSurfaceChange(events);
    expect(out.map((b) => [b.bucket, b.share])).toEqual([["none", 0.8], ["mcp-drop", 0]]);
  }, 15000);
});

describe("toTraceEvent context economy mapping", () => {
  it("absent fields stay absent (byte-identical to before)", () => {
    const ev = asExchange(toTraceEvent(bus({}), 4));
    for (const k of ["callId", "promptPrefixHash", "toolSurfaceHash", "contextWindow", "toolSchemas", "context"]) {
      expect(k in ev).toBe(false);
    }
  }, 15000);

  it("carries the W2 prefix hashes core already publishes", () => {
    const ev = asExchange(toTraceEvent(bus({ promptPrefixHash: "p1", toolSurfaceHash: "t1" }), 4));
    expect(ev.promptPrefixHash).toBe("p1");
    expect(ev.toolSurfaceHash).toBe("t1");
  }, 15000);

  it("carries well-formed callId, window, manifest and attribution verbatim", () => {
    const window = { tokens: 32768, source: "provider" };
    const ev = asExchange(toTraceEvent(bus({ callId: "c1", contextWindow: window, toolSchemas: manifest, context }), 4));
    expect(ev.callId).toBe("c1");
    expect(ev.contextWindow).toEqual({ tokens: 32768, source: "provider" });
    expect(ev.toolSchemas).toEqual(manifest);
    expect(ev.context).toEqual(context);
  }, 15000);

  it("keeps an estimated window (fallback guess for a model with no known window)", () => {
    const ev = asExchange(toTraceEvent(bus({ contextWindow: { tokens: 128000, source: "estimated" } }), 4));
    expect(ev.contextWindow).toEqual({ tokens: 128000, source: "estimated" });
  }, 15000);

  it("drops a window whose source is not a known member", () => {
    const ev = asExchange(toTraceEvent(bus({ contextWindow: { tokens: 128000, source: "guessed" } }), 4));
    expect("contextWindow" in ev).toBe(false);
  }, 15000);

  it("drops malformed values instead of passing them to readers", () => {
    const ev = asExchange(
      toTraceEvent(
        bus({
          callId: "",
          contextWindow: { tokens: 0, source: "provider" },
          toolSchemas: { hash: "h", tools: [{ name: "x" }] },
          context: { sections: [{ section: "persona", chars: 1, tokens: 1, tokenSource: "guess" }] },
        }),
        4,
      ),
    );
    for (const k of ["callId", "contextWindow", "toolSchemas", "context"]) expect(k in ev).toBe(false);
  }, 15000);

  it("links tool calls and rendered signals to the producing exchange", () => {
    const start = toTraceEvent({ _tag: "ToolCallStarted", taskId: "run-1", toolName: "web-search", callId: "tc1", llmCallId: "c1" } as AgentEvent, 5);
    const end = toTraceEvent(
      { _tag: "ToolCallCompleted", taskId: "run-1", toolName: "web-search", callId: "tc1", durationMs: 3, success: true, llmCallId: "c1" } as AgentEvent,
      6,
    );
    const rendered = toTraceEvent(
      { _tag: "SignalRenderedEmitted", taskId: "run-1", iteration: 1, timestamp: 1, signalId: "sig-1-0", renderedInIter: 1, renderedSection: "guidance", llmCallId: "c2" } as AgentEvent,
      7,
    );
    expect(start?.kind === "tool-call-start" ? start.llmCallId : undefined).toBe("c1");
    expect(end?.kind === "tool-call-end" ? end.llmCallId : undefined).toBe("c1");
    expect(rendered?.kind === "signal-rendered" ? rendered.llmCallId : undefined).toBe("c2");
  }, 15000);

  it("tool-call and signal events without the link are unchanged", () => {
    const start = toTraceEvent({ _tag: "ToolCallStarted", taskId: "run-1", toolName: "web-search", callId: "tc1" } as AgentEvent, 5);
    expect(start !== null && "llmCallId" in start).toBe(false);
  }, 15000);
});

describe("context attribution readers", () => {
  const base: LLMExchangeEvent = {
    ...OLD_EXCHANGE,
    messages: [{ role: "user", content: "task" }],
    toolSchemaNames: ["web-search"],
  };
  const ex = (over: Partial<LLMExchangeEvent>): LLMExchangeEvent => ({ ...base, ...over });

  it("cachedInputTokens reports a real 0 as 0 and an unreported count as undefined", () => {
    expect(cachedInputTokens(ex({ response: { content: "", tokensIn: 100, cacheReadTokensIn: 0 } }))).toBe(0);
    expect(cachedInputTokens(ex({ response: { content: "", tokensIn: 100, cacheReadTokensIn: 88 } }))).toBe(88);
    expect(cachedInputTokens(ex({}))).toBeUndefined();
  }, 15000);

  it("cachedInputTokens counts an absent Gemini count as 0, but never for Ollama or a missing tokensIn", () => {
    expect(cachedInputTokens(ex({ provider: "gemini", response: { content: "", tokensIn: 100 } }))).toBe(0);
    expect(cachedInputTokens(ex({ provider: "gemini", response: { content: "", tokensIn: 100, cacheReadTokensIn: 40 } }))).toBe(40);
    expect(cachedInputTokens(ex({ provider: "gemini", response: { content: "" } }))).toBeUndefined();
    expect(cachedInputTokens(ex({ provider: "ollama", response: { content: "", tokensIn: 100 } }))).toBeUndefined();
  }, 15000);

  it("exchangePurpose returns the stamped purpose", () => {
    expect(exchangePurpose(ex({ purpose: "think" }))).toBe("think");
  }, 15000);

  it("apportionSectionTokens splits the provider total over sections and schemas", () => {
    // weights: persona 100, history 300, schemas 2400/4 = 600 -> total 1000
    const parts = apportionSectionTokens(ex({ context, toolSchemas: manifest })) ?? [];
    expect(parts.map((p) => [p.section, p.tokens])).toEqual([
      ["persona", 120],
      ["history", 360],
      ["tool-schemas", 720],
    ]);
    expect(parts.every((p) => p.tokenSource === "apportioned")).toBe(true);
    expect(parts.reduce((a, p) => a + p.tokens, 0)).toBe(1200);
  }, 15000);

  it("resolveToolSchemaBodies walks back to the last exchange with the same hash", () => {
    const first = ex({ seq: 1, callId: "c1", toolSchemas: manifest });
    const second = ex({ seq: 2, callId: "c2", toolSchemas: { hash: "h-a", tools: manifest.tools } });
    const third = ex({ seq: 3, callId: "c3", toolSchemas: { hash: "h-b", tools: [] } });
    const events: TraceEvent[] = [first, second, third];
    expect(resolveToolSchemaBodies(events, "c2")).toEqual(manifest.bodies);
    expect(resolveToolSchemaBodies(events, "c3")).toBeUndefined();
    expect(resolveToolSchemaBodies(events, "missing")).toBeUndefined();
    expect(exchangeByCallId(events, "c2")?.seq).toBe(2);
  }, 15000);
});

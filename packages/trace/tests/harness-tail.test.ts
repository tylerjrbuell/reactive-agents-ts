// Run: bun test packages/trace/tests/harness-tail.test.ts --timeout 15000
/**
 * `ContextAttribution.harnessTail` (GH #356): the harness-written message tail,
 * resource meter last, recorded whole beside the 2000-char cut on
 * `llm-exchange.messages[].content`. Additive optional: old traces still load.
 */
import { describe, it, expect } from "bun:test";
import type { AgentEvent } from "@reactive-agents/core";
import { checkTraceEvent, isTraceEvent, parseTrace, type LLMExchangeEvent, type TraceEvent } from "../src/index.js";
import { toTraceEvent } from "../src/normalize.js";
import { isContextAttribution, type ContextAttribution } from "../src/context-attribution.js";

const METER = "[resources: 3/10 steps, 41% context]";
const TAIL = `${"harness frame line\n".repeat(150)}${METER}`; // > 2000 chars, meter last
const sections: ContextAttribution["sections"] = [{ section: "persona", chars: 400, tokens: 100, tokenSource: "estimate" }];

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
    toolSchemaNames: [],
    response: { content: "ok", tokensIn: 1200, tokensOut: 40 },
    ...extra,
  }) as AgentEvent;

const asExchange = (e: TraceEvent | null): LLMExchangeEvent => {
  if (e === null || e.kind !== "llm-exchange") throw new Error("expected llm-exchange");
  return e;
};

const exchangeLine = (context: unknown): Record<string, unknown> => ({
  runId: "run-1", timestamp: 1000, iter: 0, seq: 4, kind: "llm-exchange",
  provider: "ollama", model: "qwen3:4b", requestKind: "stream", systemPrompt: "sys",
  messages: [{ role: "user", content: "task" }], toolSchemaNames: [],
  response: { content: "ok" },
  ...(context === undefined ? {} : { context }),
});

describe("harnessTail", () => {
  it("(a) survives normalize and schema decode intact, meter last", () => {
    expect(TAIL.length).toBeGreaterThan(2000);
    const ev = asExchange(toTraceEvent(bus({ context: { sections, harnessTail: TAIL } }), 4));
    expect(ev.context?.harnessTail).toBe(TAIL);
    expect(checkTraceEvent(ev).ok).toBe(true);
    const back = asExchange(parseTrace(JSON.stringify(ev)).events[0] ?? null);
    expect(back.context?.harnessTail).toBe(TAIL);
    expect(back.context?.harnessTail?.endsWith(METER)).toBe(true);
  }, 15000);

  it("(b) absent stays absent", () => {
    const ev = asExchange(toTraceEvent(bus({ context: { sections } }), 4));
    expect(ev.context).toBeDefined();
    expect("harnessTail" in (ev.context ?? {})).toBe(false);
  }, 15000);

  it("(c) an old-shape trace without the field still decodes", () => {
    const trace = parseTrace(JSON.stringify(exchangeLine({ sections })));
    expect(trace.events).toHaveLength(1);
    expect(asExchange(trace.events[0] ?? null).context?.harnessTail).toBeUndefined();
  }, 15000);

  it("(d) trace passes message content whole; the cut is upstream, the tail is independent", () => {
    // The 2000-char cut lives in llm-provider's exchange projection, not here:
    // trace records whatever messages it is handed. Hand it a cut message and a
    // whole tail: both arrive as given.
    const cut = "x".repeat(2000);
    const ev = asExchange(
      toTraceEvent(bus({ messages: [{ role: "user", content: cut }], context: { sections, harnessTail: TAIL } }), 4),
    );
    expect(ev.messages[0]?.content).toHaveLength(2000);
    expect(ev.context?.harnessTail).toBe(TAIL);
  }, 15000);

  it("(e) a non-string harnessTail fails the guard, the event is not carried with it, and a load skips it", () => {
    expect(isContextAttribution({ sections, harnessTail: 42 })).toBe(false);
    expect(isContextAttribution({ sections, harnessTail: TAIL })).toBe(true);
    const ev = asExchange(toTraceEvent(bus({ context: { sections, harnessTail: 42 } }), 4));
    expect("context" in ev).toBe(false);
    expect(isTraceEvent(exchangeLine({ sections, harnessTail: 42 }))).toBe(false);
    expect(parseTrace(JSON.stringify(exchangeLine({ sections, harnessTail: 42 }))).events).toHaveLength(0);
  }, 15000);
});

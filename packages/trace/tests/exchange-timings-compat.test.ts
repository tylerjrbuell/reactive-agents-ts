// Run: bun test packages/trace/tests/exchange-timings-compat.test.ts --timeout 15000
/**
 * Provider timings on the llm-exchange trace event (0.20.1).
 *
 * `LLMExchangeEvent.response.timings` is additive optional and typed as core's
 * `ProviderTimingsReport`: a recorded JSONL line carrying the load / prefill /
 * decode / total split parses, the field reads typed, `toTraceEvent` copies it
 * verbatim from the bus event, and exchanges without it keep loading.
 */
import { describe, it, expect } from "bun:test";
import type { AgentEvent, ProviderTimingsReport } from "@reactive-agents/core";
import { parseTrace } from "../src/replay.js";
import { toTraceEvent } from "../src/normalize.js";
import type { LLMExchangeEvent, TraceEvent } from "../src/events.js";

const timings: ProviderTimingsReport = { loadMs: 1200, prefillMs: 340, decodeMs: 2100, totalMs: 3700 };

const EXCHANGE = {
  runId: "run-1",
  timestamp: 1000,
  iter: 0,
  seq: 3,
  kind: "llm-exchange",
  provider: "ollama",
  model: "qwen3:4b",
  requestKind: "complete",
  systemPrompt: "sys",
  messages: [{ role: "user", content: "hi" }],
  toolSchemaNames: [],
  response: { content: "hello", tokensOut: 12, durationMs: 3800 },
};

const asExchange = (ev: TraceEvent | undefined | null): LLMExchangeEvent | undefined =>
  ev !== undefined && ev !== null && ev.kind === "llm-exchange" ? ev : undefined;

describe("llm-exchange provider timings", () => {
  it("a recorded JSONL line with response.timings round-trips, field typed", () => {
    const line = JSON.stringify({ ...EXCHANGE, response: { ...EXCHANGE.response, timings } });
    const trace = parseTrace(`${line}\n`);
    expect(trace.events).toHaveLength(1);
    const ex = asExchange(trace.events[0]);
    // Typed read: compiles only because the field is declared on the event.
    const read: ProviderTimingsReport | undefined = ex?.response.timings;
    const prefill: number | undefined = ex?.response.timings?.prefillMs;
    expect(read).toEqual(timings);
    expect(prefill).toBe(340);
  }, 15000);

  it("a partial split (provider reports only some parts) round-trips", () => {
    const partial: ProviderTimingsReport = { totalMs: 900 };
    const line = JSON.stringify({ ...EXCHANGE, response: { ...EXCHANGE.response, timings: partial } });
    expect(asExchange(parseTrace(line).events[0])?.response.timings).toEqual(partial);
  }, 15000);

  it("an exchange recorded without timings still loads, field absent", () => {
    const ex = asExchange(parseTrace(JSON.stringify(EXCHANGE)).events[0]);
    expect(ex).toBeDefined();
    expect(ex?.response.timings).toBeUndefined();
  }, 15000);

  it("toTraceEvent copies the timings verbatim from LLMExchangeEmitted", () => {
    const raw: AgentEvent = {
      _tag: "LLMExchangeEmitted",
      taskId: "run-1",
      timestamp: 1000,
      iteration: 0,
      provider: "ollama",
      model: "qwen3:4b",
      requestKind: "complete",
      systemPrompt: "sys",
      messages: [{ role: "user", content: "hi" }],
      toolSchemaNames: [],
      response: { content: "hello", tokensOut: 12, stopReason: "end_turn", timings },
    };
    expect(asExchange(toTraceEvent(raw, 3))?.response.timings).toEqual(timings);
  }, 15000);
});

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

describe("llm-exchange response.usage", () => {
  it("a recorded JSONL line with response.usage round-trips through parseTrace", () => {
    const usage = { inputTokens: 128, outputTokens: 32, totalTokens: 160 };
    const line = JSON.stringify({ ...EXCHANGE, response: { ...EXCHANGE.response, tokensIn: 128, tokensOut: 32, usage } });
    const ex = asExchange(parseTrace(`${line}\n`).events[0]);
    expect(ex?.response.usage).toEqual(usage);
  }, 15000);

  it("toTraceEvent preserves explicit response.usage from LLMExchangeEmitted", () => {
    const usage = { inputTokens: 240, outputTokens: 45, totalTokens: 285 };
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
      response: { content: "hello", tokensIn: 240, tokensOut: 45, usage },
    };
    expect(asExchange(toTraceEvent(raw, 3))?.response.usage).toEqual(usage);
  }, 15000);

  it("toTraceEvent derives response.usage from numeric tokensIn/tokensOut when usage is absent", () => {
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
      response: { content: "hello", tokensIn: 150, tokensOut: 25, stopReason: "end_turn" },
    };
    const ex = asExchange(toTraceEvent(raw, 3));
    expect(ex?.response.usage).toEqual({ inputTokens: 150, outputTokens: 25, totalTokens: 175 });
  }, 15000);

  it("toTraceEvent leaves response.usage absent when no numeric token counts exist", () => {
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
      response: { content: "hello", stopReason: "end_turn" },
    };
    const ex = asExchange(toTraceEvent(raw, 3));
    expect(ex).toBeDefined();
    expect(ex?.response.usage).toBeUndefined();
    expect("usage" in (ex?.response ?? {})).toBe(false);
  }, 15000);

  it("parseTrace rejects malformed response.usage field types", () => {
    const badLine = JSON.stringify({
      ...EXCHANGE,
      response: { ...EXCHANGE.response, usage: { inputTokens: "128", outputTokens: 32, totalTokens: 160 } },
    });
    const trace = parseTrace(`${badLine}\n`);
    expect(trace.events).toHaveLength(0);
    expect(trace.skipped).toEqual({ "schema:llm-exchange": 1 });
  }, 15000);
});

describe("llm-exchange systemPromptChars and availableSkillsChars", () => {
  it("a recorded JSONL line with systemPromptChars and availableSkillsChars round-trips, fields typed", () => {
    const line = JSON.stringify({
      ...EXCHANGE,
      systemPromptChars: 4096,
      availableSkillsChars: 1280,
    });
    const trace = parseTrace(`${line}\n`);
    expect(trace.events).toHaveLength(1);
    const ex = asExchange(trace.events[0]);
    const sysChars: number | undefined = ex?.systemPromptChars;
    const skillsChars: number | undefined = ex?.availableSkillsChars;
    expect(sysChars).toBe(4096);
    expect(skillsChars).toBe(1280);
  }, 15000);

  it("an exchange recorded without systemPromptChars/availableSkillsChars still loads (historical golden compat)", () => {
    const ex = asExchange(parseTrace(`${JSON.stringify(EXCHANGE)}\n`).events[0]);
    expect(ex).toBeDefined();
    expect(ex?.systemPromptChars).toBeUndefined();
    expect(ex?.availableSkillsChars).toBeUndefined();
    expect("systemPromptChars" in (ex ?? {})).toBe(false);
    expect("availableSkillsChars" in (ex ?? {})).toBe(false);
  }, 15000);

  it("toTraceEvent includes finite non-negative systemPromptChars and availableSkillsChars (including 0)", () => {
    const raw = {
      _tag: "LLMExchangeEmitted",
      taskId: "run-1",
      timestamp: 1000,
      iteration: 0,
      provider: "ollama",
      model: "qwen3:4b",
      requestKind: "complete",
      systemPrompt: "sys",
      systemPromptChars: 2048,
      availableSkillsChars: 0,
      messages: [{ role: "user", content: "hi" }],
      toolSchemaNames: [],
      response: { content: "hello", stopReason: "end_turn" },
    } as AgentEvent;
    const ex = asExchange(toTraceEvent(raw, 3));
    expect(ex?.systemPromptChars).toBe(2048);
    expect(ex?.availableSkillsChars).toBe(0);
  }, 15000);

  it("toTraceEvent omits systemPromptChars and availableSkillsChars when absent or invalid (never synthesizes)", () => {
    const rawAbsent: Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }> = {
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
      response: { content: "hello", stopReason: "end_turn" },
    };
    const exAbsent = asExchange(toTraceEvent(rawAbsent, 3));
    expect(exAbsent).toBeDefined();
    expect("systemPromptChars" in (exAbsent ?? {})).toBe(false);
    expect("availableSkillsChars" in (exAbsent ?? {})).toBe(false);

    const rawInvalid: AgentEvent = {
      ...rawAbsent,
      systemPromptChars: -10,
      availableSkillsChars: Number.NaN,
    };
    const exInvalid = asExchange(toTraceEvent(rawInvalid, 4));
    expect(exInvalid).toBeDefined();
    expect("systemPromptChars" in (exInvalid ?? {})).toBe(false);
    expect("availableSkillsChars" in (exInvalid ?? {})).toBe(false);

    const rawInfinity: AgentEvent = {
      ...rawAbsent,
      systemPromptChars: Number.POSITIVE_INFINITY,
      availableSkillsChars: Number.POSITIVE_INFINITY,
    };
    const exInfinity = asExchange(toTraceEvent(rawInfinity, 5));
    expect(exInfinity).toBeDefined();
    expect("systemPromptChars" in (exInfinity ?? {})).toBe(false);
    expect("availableSkillsChars" in (exInfinity ?? {})).toBe(false);

    const rawNonNumeric: AgentEvent = JSON.parse(
      JSON.stringify({
        ...rawAbsent,
        systemPromptChars: "2048",
        availableSkillsChars: "1280",
      }),
    );
    const exNonNumeric = asExchange(toTraceEvent(rawNonNumeric, 6));
    expect(exNonNumeric).toBeDefined();
    expect("systemPromptChars" in (exNonNumeric ?? {})).toBe(false);
    expect("availableSkillsChars" in (exNonNumeric ?? {})).toBe(false);
  }, 15000);

  it("parseTrace rejects malformed non-numeric systemPromptChars or availableSkillsChars", () => {
    const badSys = JSON.stringify({ ...EXCHANGE, systemPromptChars: "4096" });
    const traceSys = parseTrace(`${badSys}\n`);
    expect(traceSys.events).toHaveLength(0);
    expect(traceSys.skipped).toEqual({ "schema:llm-exchange": 1 });

    const badSkills = JSON.stringify({ ...EXCHANGE, availableSkillsChars: "1280" });
    const traceSkills = parseTrace(`${badSkills}\n`);
    expect(traceSkills.events).toHaveLength(0);
    expect(traceSkills.skipped).toEqual({ "schema:llm-exchange": 1 });
  }, 15000);
});

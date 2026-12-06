// Context economy (2026-12-01): optional per-call attribution fields on
// LLMExchangeEmitted, and `llmCallId` joins on tool calls and rendered signals.
// Type-level pins: old producers still compile, new fields are typed.
import { describe, it, expect } from "bun:test";
import type { AgentEvent, ContextAttribution, ContextWindowSize, ToolSchemaManifest } from "../src/index.js";

type Pressure = Extract<AgentEvent, { _tag: "ContextPressure" }>;
type Exchange = Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }>;
type ToolStarted = Extract<AgentEvent, { _tag: "ToolCallStarted" }>;
type ToolCompleted = Extract<AgentEvent, { _tag: "ToolCallCompleted" }>;
type SignalRendered = Extract<AgentEvent, { _tag: "SignalRenderedEmitted" }>;

const base: Exchange = {
  _tag: "LLMExchangeEmitted",
  taskId: "t1",
  iteration: 1,
  provider: "test",
  model: "m",
  requestKind: "complete",
  systemPrompt: undefined,
  messages: [],
  toolSchemaNames: [],
  response: { content: "ok" },
  timestamp: 1,
};

describe("context attribution event fields", () => {
  it("an exchange without the new fields still type-checks (additive)", () => {
    expect(base.callId).toBeUndefined();
    expect(base.context).toBeUndefined();
  });

  it("an exchange carries callId, window, tool manifest and section sizes", () => {
    const toolSchemas: ToolSchemaManifest = {
      hash: "h1",
      tools: [{ name: "web-search", wireChars: 412, tokens: 103, tokenSource: "estimate" }],
      bodies: [{ name: "web-search", schema: { type: "object" } }],
    };
    const context: ContextAttribution = {
      sections: [{ section: "persona", chars: 200, tokens: 50, tokenSource: "estimate" }],
      changes: [{ change: "compressed", section: "tool-results", ref: "r1", tool: "web-search", charsBefore: 9000, charsAfter: 300 }],
    };
    const e: Exchange = {
      ...base,
      callId: "c1",
      contextWindow: { tokens: 8192, source: "provider" },
      toolSchemas,
      context,
    };
    expect(e.toolSchemas?.tools[0]?.wireChars).toBe(412);
    expect(e.context?.sections[0]?.section).toBe("persona");
  });

  it("tool calls and rendered signals join to the exchange by llmCallId", () => {
    const started: ToolStarted = { _tag: "ToolCallStarted", taskId: "t1", toolName: "web-search", callId: "tc1", llmCallId: "c1" };
    const completed: ToolCompleted = {
      _tag: "ToolCallCompleted",
      taskId: "t1",
      toolName: "web-search",
      callId: "tc1",
      durationMs: 5,
      success: true,
      llmCallId: "c1",
    };
    const signal: SignalRendered = {
      _tag: "SignalRenderedEmitted",
      taskId: "t1",
      iteration: 1,
      signalId: "s1",
      renderedInIter: 1,
      renderedSection: "guidance",
      llmCallId: "c1",
      timestamp: 1,
    };
    expect([started.llmCallId, completed.llmCallId, signal.llmCallId]).toEqual(["c1", "c1", "c1"]);
  });

  it("a window can be flagged estimated (fallback guess, not a measurement)", () => {
    const w: ContextWindowSize = { tokens: 128_000, source: "estimated" };
    expect(w.source).toBe("estimated");
  });

  it("ContextPressure carries an optional windowSource; older producers still compile", () => {
    const old: Pressure = {
      _tag: "ContextPressure",
      taskId: "t1",
      utilizationPct: 9,
      tokensUsed: 11_520,
      tokensAvailable: 116_480,
      level: "low",
    };
    const flagged: Pressure = { ...old, windowSource: "estimated" };
    expect(old.windowSource).toBeUndefined();
    expect(flagged.windowSource).toBe("estimated");
    // Same union as ContextWindowSize.source, so a resolved window passes straight through.
    const w: ContextWindowSize = { tokens: 8192, source: "provider" };
    const fromWindow: Pressure = { ...old, windowSource: w.source };
    expect(fromWindow.windowSource).toBe("provider");
  });
});

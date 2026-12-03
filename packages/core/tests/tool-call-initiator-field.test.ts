// ToolCallStarted and ToolCallCompleted carry an optional `initiator` (2026-12-02)
// so consumers can tell a harness-made tool call (for example input prefetch,
// which runs before any model call) from one a model reply requested. A missing
// `llmCallId` cannot tell them apart: some emitters omit it on model calls too.
// Type-level pins: old producers still compile, the field is a closed literal,
// and it survives a JSON round trip (the trace wire form).
import { describe, it, expect } from "bun:test";
import type { AgentEvent } from "../src/index.js";

type ToolStarted = Extract<AgentEvent, { _tag: "ToolCallStarted" }>;
type ToolCompleted = Extract<AgentEvent, { _tag: "ToolCallCompleted" }>;

const started: ToolStarted = { _tag: "ToolCallStarted", taskId: "t1", toolName: "file-read", callId: "tc1" };
const completed: ToolCompleted = {
  _tag: "ToolCallCompleted",
  taskId: "t1",
  toolName: "file-read",
  callId: "tc1",
  durationMs: 3,
  success: true,
};

describe("ToolCallStarted / ToolCallCompleted initiator", () => {
  it("events without the field still type-check (additive)", () => {
    expect(started.initiator).toBeUndefined();
    expect(completed.initiator).toBeUndefined();
  });

  it("round-trips through JSON on both events", () => {
    const s: ToolStarted = { ...started, initiator: "harness" };
    const c: ToolCompleted = { ...completed, initiator: "harness" };
    const backS = JSON.parse(JSON.stringify(s)) as ToolStarted;
    const backC = JSON.parse(JSON.stringify(c)) as ToolCompleted;
    expect(backS).toEqual(s);
    expect(backC).toEqual(c);
    expect(backS.initiator).toBe("harness");
    expect(backC.initiator).toBe("harness");
  });

  it("rejects any other initiator at the type level", () => {
    // @ts-expect-error "model" is not a valid initiator (absent means model-requested)
    const bad: ToolStarted = { ...started, initiator: "model" };
    expect<string | undefined>(bad.initiator).toBe("model");
  });
});

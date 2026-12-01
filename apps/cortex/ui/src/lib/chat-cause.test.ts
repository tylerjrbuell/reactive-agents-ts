import { describe, expect, test } from "bun:test";
import { buildRunTrees } from "./chat-export.js";
import { chatCauseLoops } from "./chat-cause.js";

const line = (o: Record<string, unknown>) => JSON.stringify({ runId: "R", rootRunId: "R", timestamp: 1, seq: 0, ...o });
const text = [
  line({ kind: "run-started", iter: -1, task: "t", model: "m", provider: "p", config: {}, depth: 0 }),
  line({ kind: "llm-exchange", iter: 0, provider: "p", model: "m", requestKind: "stream", systemPrompt: "s", messages: [], toolSchemaNames: [], response: { content: "a", tokensIn: 1, tokensOut: 1 } }),
  line({ kind: "tool-call-start", iter: 0, toolName: "x", args: {} }),
  line({ kind: "llm-exchange", iter: 1, provider: "p", model: "m", requestKind: "stream", systemPrompt: "s", messages: [], toolSchemaNames: [], response: { content: "b", tokensIn: 1, tokensOut: 1 } }),
  line({ kind: "run-completed", iter: -1, status: "success", output: "done", totalTokens: 2, totalCostUsd: 0, durationMs: 1 }),
].join("\n");

describe("chatCauseLoops", () => {
  test("shifts the tracer's 0-based iterations to the diagnosis's 1-based loops", () => {
    const run = buildRunTrees(text)[0];
    const { loops, callLoops, callOf } = chatCauseLoops(run);
    expect([...loops].sort()).toEqual([1, 2]);
    expect([...callLoops].sort()).toEqual([1, 2]);
    expect(callOf(1)).toBeDefined();
    expect(callOf(1)).not.toBe(callOf(2));
    expect(callOf(9)).toBeUndefined();
  });

  test("before the trace loads there is nothing to link", () => {
    const { loops, callLoops, callOf } = chatCauseLoops(undefined);
    expect(loops.size).toBe(0);
    expect(callLoops.size).toBe(0);
    expect(callOf(1)).toBeUndefined();
  });
});

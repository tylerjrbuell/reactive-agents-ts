import { describe, expect, test } from "bun:test";
import { initialRunState, reduceRunState, runCost, runSteps, type RunState, type SeqStamped, type UiStreamEvent } from "../src/index.js";

const build = (events: SeqStamped<UiStreamEvent>[]): RunState => events.reduce((s, e) => reduceRunState(s, e), initialRunState());

describe("runCost", () => {
  test("zero before any cost event, then the run's running total", () => {
    expect(runCost(initialRunState())).toEqual({ tokens: 0, usd: 0 });
    expect(runCost(build([{ _tag: "CostDelta", tokens: 42, usd: 0.01, seq: 1 }]))).toEqual({ tokens: 42, usd: 0.01 });
  });
});

describe("runSteps", () => {
  test("a completed tool call replaces the row its start opened; thoughts and iterations keep stream order", () => {
    const steps = runSteps(
      build([
        { _tag: "IterationProgress", iteration: 1, maxIterations: 5, status: "thinking", seq: 1 },
        { _tag: "ToolCallStarted", toolName: "web-search", callId: "c1", seq: 2 },
        { _tag: "ThoughtEmitted", content: "x".repeat(200), iteration: 1, seq: 3 },
        { _tag: "ToolCallCompleted", toolName: "web-search", callId: "c1", durationMs: 120, success: true, seq: 4 },
      ]),
    );
    expect(steps.map((s) => s.kind)).toEqual(["iteration", "tool", "thought"]);
    expect(steps[0]?.label).toBe("iteration 1");
    expect(steps[1]).toEqual({ kind: "tool", label: "✓ web-search", seq: 4, durationMs: 120, success: true });
    expect(steps[2]?.label.length).toBe(80);
  });

  test("a completion with no recorded start still gets a row; an open call shows as started", () => {
    const steps = runSteps(
      build([
        { _tag: "ToolCallCompleted", toolName: "a", callId: "c0", durationMs: 1, success: false, seq: 1 },
        { _tag: "ToolCallStarted", toolName: "b", callId: "c1", seq: 2 },
      ]),
    );
    expect(steps.map((s) => s.label)).toEqual(["✓ a", "→ b"]);
    expect(steps[0]?.success).toBe(false);
  });
});

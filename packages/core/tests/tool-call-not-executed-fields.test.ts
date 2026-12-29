// ToolCallCompleted carries `notExecuted` and `failureKind` (2026-12-02) so a
// trace can show a tool call that never ran and why a failed call failed.
// Type-level pins: old producers still compile, new fields are typed, and the
// fields survive a JSON round trip (the trace wire form).
import { describe, it, expect } from "bun:test";
import type { AgentEvent, ToolCallFailureKind } from "../src/index.js";

type ToolCompleted = Extract<AgentEvent, { _tag: "ToolCallCompleted" }>;

const base: ToolCompleted = {
  _tag: "ToolCallCompleted",
  taskId: "t1",
  toolName: "code-execute",
  callId: "tc1",
  durationMs: 0,
  success: false,
};

describe("ToolCallCompleted notExecuted / failureKind", () => {
  it("an event without the new fields still type-checks (additive)", () => {
    expect(base.notExecuted).toBeUndefined();
    expect(base.failureKind).toBeUndefined();
  });

  it("accepts every failure kind", () => {
    const kinds: readonly ToolCallFailureKind[] = ["not-executed", "refused", "failed", "timed-out"];
    for (const failureKind of kinds) {
      const e: ToolCompleted = { ...base, failureKind };
      expect(e.failureKind).toBe(failureKind);
    }
  });

  it("round-trips through JSON", () => {
    const e: ToolCompleted = { ...base, notExecuted: true, failureKind: "not-executed", error: "unsupported language" };
    const back = JSON.parse(JSON.stringify(e)) as ToolCompleted;
    expect(back).toEqual(e);
    expect(back.notExecuted).toBe(true);
    expect(back.failureKind).toBe("not-executed");
  });

  it("rejects an unknown failure kind at the type level", () => {
    // @ts-expect-error "crashed" is not a ToolCallFailureKind
    const bad: ToolCompleted = { ...base, failureKind: "crashed" };
    expect<string | undefined>(bad.failureKind).toBe("crashed");
  });
});

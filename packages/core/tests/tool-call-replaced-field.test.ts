// ToolCallCompleted carries `replaced` (2026-12-10) so a trace can tell a call
// the harness answered itself (duplicate replay or refusal, repetition guard,
// write-before-read, tool policy) from one the tool ran. Type-level pins: old
// producers still compile, the field is allowed on success and failure, and an
// unknown reason is rejected.
import { describe, it, expect } from "bun:test";
import type { AgentEvent, ToolCallReplacedReason } from "../src/index.js";

type ToolCompleted = Extract<AgentEvent, { _tag: "ToolCallCompleted" }>;

const base: ToolCompleted = {
  _tag: "ToolCallCompleted",
  taskId: "t1",
  toolName: "file-write",
  callId: "tc1",
  durationMs: 0,
  success: false,
};

describe("ToolCallCompleted replaced", () => {
  it("an event without the field still type-checks (additive)", () => {
    expect(base.replaced).toBeUndefined();
  });

  it("accepts every reason on success and on failure", () => {
    const reasons: readonly ToolCallReplacedReason[] = [
      "duplicate-replay",
      "duplicate-refusal",
      "repetition-guard",
      "write-before-read",
      "tool-policy",
    ];
    for (const replaced of reasons) {
      for (const success of [true, false]) {
        const e: ToolCompleted = { ...base, success, replaced };
        expect(e.replaced).toBe(replaced);
        expect(e.success).toBe(success);
      }
    }
  });

  it("round-trips through JSON", () => {
    const e: ToolCompleted = { ...base, success: true, replaced: "duplicate-replay", result: "cached" };
    const back = JSON.parse(JSON.stringify(e)) as ToolCompleted;
    expect(back).toEqual(e);
    expect(back.replaced).toBe("duplicate-replay");
  });

  it("rejects an unknown reason at the type level", () => {
    // @ts-expect-error "bogus" is not a ToolCallReplacedReason
    const bad: ToolCompleted = { ...base, replaced: "bogus" };
    expect<string | undefined>(bad.replaced).toBe("bogus");
  });
});

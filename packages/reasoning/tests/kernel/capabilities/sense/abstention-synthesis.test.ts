// Run: bun test packages/reasoning/tests/kernel/capabilities/sense/abstention-synthesis.test.ts --timeout 15000
//
// GH #206: honest abstention synthesis on effort exhaustion.
//
// A run that stops after effort (iteration/tool budget exhausted, or its
// terminal was rejected) with no verified output must ship a deterministic
// abstention naming what was attempted, not empty output. These tests pin the
// two decisions the synthesis rests on: WHEN to synthesize (which terminals)
// and WHAT to say (the attempts summary). Both are pure; the mint that wires
// them is covered in finalize-result-abstention.test.ts.
import { describe, it, expect } from "bun:test";
import type { ReasoningStep } from "../../../../src/types/step.js";
import {
  buildAbstentionOutput,
  shouldSynthesizeAbstention,
  summarizeAttempts,
} from "../../../../src/kernel/capabilities/sense/abstention-synthesis.js";

let seq = 0;
function step(
  type: ReasoningStep["type"],
  metadata?: ReasoningStep["metadata"],
): ReasoningStep {
  seq += 1;
  return {
    id: `s${seq}` as ReasoningStep["id"],
    type,
    content: `${type} content`,
    timestamp: new Date(0),
    ...(metadata ? { metadata } : {}),
  };
}

describe("shouldSynthesizeAbstention: which terminals get an abstention", () => {
  it("fires for exhaustion / model-gave-up terminals", () => {
    for (const reason of [
      "end_turn",
      "llm_end_turn",
      "max_iterations",
      "budget_exceeded",
      "loop_graceful",
      "controller_early_stop:low_delta",
      undefined,
    ]) {
      expect(shouldSynthesizeAbstention(reason)).toBe(true);
    }
  });

  it("never fires for infrastructure faults (keep the real provider cause)", () => {
    expect(shouldSynthesizeAbstention("llm_error")).toBe(false);
    expect(shouldSynthesizeAbstention("kernel_error")).toBe(false);
  });

  it("never fires for user-stop terminals (stop_requested / terminate_requested)", () => {
    expect(shouldSynthesizeAbstention("stop_requested")).toBe(false);
    expect(shouldSynthesizeAbstention("terminate_requested")).toBe(false);
  });
});

describe("summarizeAttempts: deterministic what-was-attempted summary", () => {
  it("reports 'no tool calls were made' when only thoughts exist", () => {
    expect(summarizeAttempts([step("thought"), step("thought")])).toBe(
      "no tool calls were made",
    );
  });

  it("counts attempted calls, names the tools, and counts successes", () => {
    const steps: ReasoningStep[] = [
      step("thought"),
      step("action", { toolCall: { id: "c1", name: "bench_web_search", arguments: {} } }),
      step("observation", {
        observationResult: {
          success: false,
          toolName: "bench_web_search",
          displayText: "rate limited",
          category: "web-search",
          resultKind: "error",
          preserveOnCompaction: false,
          trustLevel: "untrusted",
        },
      }),
    ];
    expect(summarizeAttempts(steps)).toBe(
      "1 tool call(s) attempted (bench_web_search), 0 succeeded",
    );
  });

  it("dedupes tool names and counts successes across steps", () => {
    const ok = (toolName: string): ReasoningStep["metadata"] => ({
      observationResult: {
        success: true,
        toolName,
        displayText: "ok",
        category: "data",
        resultKind: "data",
        preserveOnCompaction: false,
        trustLevel: "untrusted",
      },
    });
    const steps: ReasoningStep[] = [
      step("action", { toolCall: { id: "a", name: "search", arguments: {} } }),
      step("observation", ok("search") as ReasoningStep["metadata"]),
      step("action", { toolCall: { id: "b", name: "read", arguments: {} } }),
      step("observation", ok("read") as ReasoningStep["metadata"]),
      step("action", { toolCall: { id: "c", name: "search", arguments: {} } }),
      step("observation", ok("search") as ReasoningStep["metadata"]),
    ];
    expect(summarizeAttempts(steps)).toBe(
      "3 tool call(s) attempted (search, read), 3 succeeded",
    );
  });
});

// 2026-11-18 (v0.19.0 prep): a compose killswitch timeout / watchdog / denial
// is not budget exhaustion; the failure cause names the killswitch instead of
// "within the available budget". Cap / budget killswitches keep that wording.
describe("buildAbstentionOutput: killswitch stops", () => {
  it("a timeout-after killswitch names itself, not the budget", () => {
    const text = buildAbstentionOutput([], { terminatedBy: "timeout-after:50ms" });
    expect(text).toContain("stopped by timeout-after:50ms");
    expect(text).not.toContain("within the available budget");
  });

  it("watchdog and approval-denial killswitches name themselves", () => {
    for (const reason of ["watchdog:no-progress-for:5000ms", "require-approval-for:denied:web_search"]) {
      const text = buildAbstentionOutput([], { terminatedBy: reason });
      expect(text).toContain(`stopped by ${reason}`);
      expect(text).not.toContain("within the available budget");
    }
  });

  it("max-iterations and budget-limit killswitches keep the budget wording", () => {
    for (const reason of ["max-iterations:5", "budget-limit:tokens:1000/512"]) {
      expect(buildAbstentionOutput([], { terminatedBy: reason })).toContain("within the available budget");
    }
  });
});

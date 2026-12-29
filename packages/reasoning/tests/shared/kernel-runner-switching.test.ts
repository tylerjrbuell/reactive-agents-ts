import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { runKernel } from "../../src/kernel/loop/runner.js";
import {
  transitionState,
  type KernelState,
  type ThoughtKernel,
} from "../../src/kernel/state/kernel-state.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";

// Strategy auto-switching is retired (no-op since 0.22): a detected loop always
// fails the run, whatever `strategySwitching` carries. These pins keep that true.

/** Kernel that loops with identical tool calls — triggers loop detection */
function makeLoopingKernel(toolAction: string): ThoughtKernel {
  return (state: KernelState, _ctx) =>
    Effect.succeed(
      transitionState(state, {
        status: "thinking",
        iteration: state.iteration + 1,
        steps: [...state.steps, makeStep("action", toolAction)],
      }),
    );
}

const testLayer = TestLLMServiceLayer();
const toolAction = JSON.stringify({ tool: "web-search", input: '{"query":"test"}' });

const runLooping = (strategySwitching?: {
  readonly enabled: boolean;
  readonly maxSwitches?: number;
  readonly fallbackStrategy?: string;
  readonly availableStrategies?: readonly string[];
}) =>
  Effect.runPromise(
    runKernel(makeLoopingKernel(toolAction), { task: "loop test" }, {
      maxIterations: 20,
      strategy: "reactive",
      kernelType: "react",
      loopDetection: { maxSameToolCalls: 3 },
      ...(strategySwitching ? { strategySwitching } : {}),
    }).pipe(Effect.provide(testLayer)),
  );

describe("Strategy switching — retired no-op config", () => {
  it("loop detection transitions to failed with no strategySwitching", async () => {
    const result = await runLooping();
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Loop detected");
  });

  it("strategySwitching.enabled: false — loop detection fails", async () => {
    const result = await runLooping({ enabled: false });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Loop detected");
  });

  it("strategySwitching.enabled: true — still fails: no switch is made", async () => {
    const result = await runLooping({
      enabled: true,
      maxSwitches: 1,
      fallbackStrategy: "plan-execute-reflect",
      availableStrategies: ["plan-execute-reflect"],
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Loop detected");
    expect(result.strategy).toBe("reactive");
  });
});

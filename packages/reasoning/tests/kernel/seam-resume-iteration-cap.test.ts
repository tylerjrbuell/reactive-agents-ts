// Run: bun test packages/reasoning/tests/kernel/seam-resume-iteration-cap.test.ts --timeout 20000
//
// A resumed run (a fork or a continue: `KernelInput.resumeState`) enforces the
// cap of THIS run (`KernelRunOptions.maxIterations`), not the cap the checkpoint
// was recorded under. The restored `state.meta.maxIterations` is the one copy
// every reader uses (ReasoningIterationProgress, the arbitrator's budget input,
// think guards), so the resume adopts the run's cap into it
// (kernel/state/resume-epoch.ts `adoptRunCap`). Cortex fork audit 2026-12-02:
// a fork with cap 5 from an origin with cap 8 showed "Iterations 4 of 8".
//
// RED-ON-CUT: make `adoptRunCap` return `state` unchanged; the progress and
// kernel-meta pins fail (they read 8).
import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBus, type AgentEvent } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { runKernel } from "../../src/kernel/loop/runner.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { adoptRunCap } from "../../src/kernel/state/resume-epoch.js";
import { serializeKernelState, deserializeKernelState } from "../../src/kernel/state/kernel-codec.js";
import {
  initialKernelState,
  transitionState,
  type KernelRunOptions,
  type KernelState,
  type ThoughtKernel,
} from "../../src/kernel/state/kernel-state.js";

type Recorded = Readonly<Record<string, unknown>> & { readonly _tag: string };

function recordingBus(): { events: Recorded[]; layer: Layer.Layer<EventBus> } {
  const events: Recorded[] = [];
  const bus: EventBus["Type"] = {
    publish: (event: AgentEvent) => {
      events.push({ ...event });
      return Effect.void;
    },
    subscribe: () => Effect.succeed(() => {}),
    on: () => Effect.succeed(() => {}),
  };
  return { events, layer: Layer.succeed(EventBus, bus) };
}

/** A checkpoint recorded at `iteration` under the origin run's cap `originCap`. */
const checkpoint = (iteration: number, originCap: number): KernelState => {
  const base = initialKernelState({ maxIterations: originCap, strategy: "reactive", kernelType: "react", taskId: "fork" });
  const steps = Array.from({ length: iteration }, (_, i) => makeStep("action", `probe-${i + 1}()`, { toolUsed: `probe-${i + 1}` }));
  return deserializeKernelState(serializeKernelState(transitionState(base, { iteration, llmCalls: iteration, steps })));
};

const forkOptions = (maxIterations: number): KernelRunOptions => ({ maxIterations, strategy: "reactive", kernelType: "react", taskId: "fork" });

describe("resumed run: one cap, the run's own", () => {
  it("fork with cap 5 from a checkpoint recorded under cap 8: progress, kernel meta and the loop bound all use 5", async () => {
    const seenCaps: unknown[] = [];
    // One action per pass, never finishing: only the cap ends the run.
    const kernel: ThoughtKernel = (state) => {
      seenCaps.push(state.meta.maxIterations);
      const next = state.iteration + 1;
      return Effect.succeed(
        transitionState(state, {
          status: "thinking",
          iteration: next,
          llmCalls: (state.llmCalls ?? 0) + 1,
          steps: [...state.steps, makeStep("action", `probe-${next}()`, { toolUsed: `probe-${next}` })],
        }),
      );
    };
    const { events, layer } = recordingBus();
    const final = await Effect.runPromise(
      runKernel(kernel, { task: "continue", resumeState: checkpoint(2, 8) }, forkOptions(5)).pipe(
        Effect.provide(Layer.merge(TestLLMServiceLayer(), layer)),
      ),
    );
    const progress = events.filter((e) => e._tag === "ReasoningIterationProgress");
    expect(progress.length).toBeGreaterThan(0);
    expect(new Set(progress.map((e) => e.maxIterations))).toEqual(new Set([5]));
    expect(new Set(seenCaps)).toEqual(new Set([5]));
    expect(final.meta.maxIterations).toBe(5);
    expect(final.iteration).toBeLessThanOrEqual(5);
  });

  it("adoptRunCap: identity off a resume and when the caps already agree", () => {
    const state = checkpoint(2, 8);
    expect(adoptRunCap(state, {}, 5)).toBe(state);
    expect(adoptRunCap(state, { resumeState: state }, 8)).toBe(state);
    expect(adoptRunCap(state, { resumeState: state }, 5).meta.maxIterations).toBe(5);
    // A raised resume cap (runtime run-resume.ts) is adopted the same way.
    expect(adoptRunCap(state, { resumeState: state }, 12).meta.maxIterations).toBe(12);
  });
});

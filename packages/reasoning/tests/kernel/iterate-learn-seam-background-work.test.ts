// Run: bun test packages/reasoning/tests/kernel/iterate-learn-seam-background-work.test.ts --timeout 15000
//
// GH #382 — the learn capability's per-iteration LearningPipeline.write is
// background work: the seam starts it and returns without waiting (the kernel's
// iteration never blocks on it), and it is registered with the agent runtime's
// BackgroundWork registry so dispose can join it.
//
// Cases:
//   (1) registry provided: the seam returns while write is still running, the
//       cursors advance, the write is registered (size 1), and awaitAll joins it.
//   (2) no registry: write still runs (fallback daemon) and the seam returns.
//   (3) no LearningPipeline: no-op, cursors unchanged, nothing registered.
import { describe, it, expect } from "bun:test";
import { Deferred, Effect, Layer, Ref } from "effect";
import { BackgroundWork, makeBackgroundWorkLayer } from "@reactive-agents/core";
import { forkIterLearnWrite } from "../../src/kernel/loop/iterate-learn-seam.js";
import {
  LearningPipeline,
  type LearningPipelineOutcome,
} from "../../src/kernel/capabilities/learn/learning-pipeline.js";
import { initialKernelState, type KernelState } from "../../src/kernel/state/kernel-state.js";
import type { ReasoningStep, StepId } from "../../src/types/step.js";

type Captured = {
  readonly observations: readonly ReasoningStep[];
  readonly decisions: readonly string[];
  readonly outcome: LearningPipelineOutcome;
};

const step = (id: string, content: string): ReasoningStep => ({
  id: id as StepId,
  type: "thought",
  content,
  timestamp: new Date(),
});

function baseState(): KernelState {
  return {
    ...initialKernelState({
      maxIterations: 3,
      strategy: "react-kernel",
      kernelType: "react",
      taskId: "learn-seam-task",
    }),
    steps: [step("s-1", "old"), step("s-2", "new-a"), step("s-3", "new-b")],
    controllerDecisionLog: ["old-decision", "new-decision"],
  };
}

/** A LearningPipeline whose write records its args, signals start, then blocks on `gate`. */
function blockingPipeline(
  captured: Ref.Ref<Captured | undefined>,
  started: Deferred.Deferred<void>,
  gate: Deferred.Deferred<void>,
): Layer.Layer<LearningPipeline> {
  return Layer.succeed(LearningPipeline, {
    write: (observations, decisions, outcome) =>
      Effect.gen(function* () {
        yield* Ref.set(captured, { observations, decisions, outcome });
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(gate);
      }),
  });
}

describe("forkIterLearnWrite — LearningPipeline.write is registered background work (GH #382)", () => {
  it("(1) registers the write with BackgroundWork, returns without waiting, and awaitAll joins it", async () => {
    const state = baseState();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const captured = yield* Ref.make<Captured | undefined>(undefined);
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        return yield* Effect.gen(function* () {
          const cursors = yield* forkIterLearnWrite({
            state,
            prevStepCountForLearn: 1,
            prevDecisionLogCountForLearn: 1,
          });
          const gateOpenAfterReturn = !(yield* Deferred.isDone(gate));
          const registry = yield* BackgroundWork;
          const sizeBefore = yield* registry.size;
          yield* Deferred.await(started);
          yield* Deferred.succeed(gate, undefined);
          const join = yield* registry.awaitAll();
          const sizeAfter = yield* registry.size;
          return {
            cursors,
            gateOpenAfterReturn,
            sizeBefore,
            join,
            sizeAfter,
            captured: yield* Ref.get(captured),
          };
        }).pipe(
          Effect.provide(
            Layer.merge(
              makeBackgroundWorkLayer({ joinTimeoutMs: 1000 }),
              blockingPipeline(captured, started, gate),
            ),
          ),
        );
      }),
    );

    expect(result.cursors).toEqual({ prevStepCountForLearn: 3, prevDecisionLogCountForLearn: 2 });
    expect(result.gateOpenAfterReturn).toBe(true);
    expect(result.sizeBefore).toBe(1);
    expect(result.join).toEqual({ timedOut: false, interrupted: 0 });
    expect(result.sizeAfter).toBe(0);
    expect(result.captured?.observations.map((s) => s.id)).toEqual(["s-2", "s-3"]);
    expect(result.captured?.decisions).toEqual(["new-decision"]);
    expect(result.captured?.outcome.success).toBe(false);
  });

  it("(2) without a BackgroundWork registry the write still runs and the seam returns", async () => {
    const state = baseState();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const captured = yield* Ref.make<Captured | undefined>(undefined);
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        return yield* Effect.gen(function* () {
          const cursors = yield* forkIterLearnWrite({
            state,
            prevStepCountForLearn: 1,
            prevDecisionLogCountForLearn: 1,
          });
          const gateOpenAfterReturn = !(yield* Deferred.isDone(gate));
          yield* Deferred.await(started);
          yield* Deferred.succeed(gate, undefined);
          return { cursors, gateOpenAfterReturn, captured: yield* Ref.get(captured) };
        }).pipe(Effect.provide(blockingPipeline(captured, started, gate)));
      }),
    );

    expect(result.cursors).toEqual({ prevStepCountForLearn: 3, prevDecisionLogCountForLearn: 2 });
    expect(result.gateOpenAfterReturn).toBe(true);
    expect(result.captured?.observations.map((s) => s.id)).toEqual(["s-2", "s-3"]);
    expect(result.captured?.decisions).toEqual(["new-decision"]);
  });

  it("(3) without a LearningPipeline the seam is a no-op and registers nothing", async () => {
    const state = baseState();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const cursors = yield* forkIterLearnWrite({
          state,
          prevStepCountForLearn: 1,
          prevDecisionLogCountForLearn: 1,
        });
        const size = yield* (yield* BackgroundWork).size;
        return { cursors, size };
      }).pipe(Effect.provide(makeBackgroundWorkLayer({ joinTimeoutMs: 1000 }))),
    );

    expect(result.cursors).toEqual({ prevStepCountForLearn: 1, prevDecisionLogCountForLearn: 1 });
    expect(result.size).toBe(0);
  });
});

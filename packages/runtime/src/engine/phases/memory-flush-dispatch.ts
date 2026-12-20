/**
 * Dispatch of the memory-flush lifecycle phase.
 *
 * Computes task complexity from iteration count, latest entropy reading,
 * and tool-call log length, then dispatches the memory flush in one
 * of three modes: trivial (skip, mark agentState="flushing"), moderate
 * (background work: started through `forkBackground` so the answer returns
 * first, registered with the agent runtime's `BackgroundWork` registry and
 * joined, with a time limit, by `agent.dispose()` before the layers close;
 * GH #382), complex (run before the run returns).
 *
 * Lifted from execution-engine.ts post-W24-A-step-1 (~2328-LOC checkpoint).
 *
 * The caller passes a `runMemoryFlush` callback so this module doesn't
 * need access to the engine's `deps: PhaseDeps` bundle. Complexity
 * classification lives in `../util.ts` (`classifyComplexity`).
 */
import { Effect } from "effect";
import { forkBackground } from "@reactive-agents/core";
import type { ExecutionContext } from "../../types.js";
import { classifyComplexity } from "../util.js";
import { trackBackgroundCost } from "../finalize/run-cost.js";

export interface MemoryFlushDispatchArgs {
  readonly ctx: ExecutionContext;
  readonly entropyLog: readonly { composite: number }[];
  readonly toolCallLog: readonly unknown[];
  readonly runMemoryFlush: (ctx: ExecutionContext) => Effect.Effect<ExecutionContext, never>;
}

export const dispatchMemoryFlush = (
  args: MemoryFlushDispatchArgs,
): Effect.Effect<ExecutionContext, never> => {
  const { entropyLog, toolCallLog, runMemoryFlush } = args;
  return Effect.gen(function* () {
    let ctx = args.ctx;
    const rrForComplexity = ctx.metadata.reasoningResult;
    const terminatedByForComplexity = (rrForComplexity?.metadata?.terminatedBy ?? "end_turn") as string;
    const latestEntropy = entropyLog.length > 0 ? entropyLog[entropyLog.length - 1] : undefined;
    const complexity = classifyComplexity(
      ctx.iteration,
      latestEntropy,
      toolCallLog.length,
      terminatedByForComplexity,
    );
    ctx = { ...ctx, metadata: { ...ctx.metadata, taskComplexity: complexity } };

    if (complexity === "trivial") {
      ctx = { ...ctx, agentState: "flushing" as const };
    } else if (complexity === "moderate") {
      const tracked = yield* trackBackgroundCost(runMemoryFlush(ctx));
      yield* forkBackground(
        "runtime/engine/phases/memory-flush-dispatch.ts:dispatchMemoryFlush",
        tracked,
      );
    } else {
      ctx = yield* runMemoryFlush(ctx);
    }
    return ctx;
  });
};

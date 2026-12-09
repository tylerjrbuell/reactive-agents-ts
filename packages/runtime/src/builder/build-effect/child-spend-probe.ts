/**
 * Child spend probe + the ONE child-spend fold.
 *
 * A delegated child runs its own engine, which arms its own run meter
 * (`engine/run-budget-arm.ts`). Its spend reaches the parent only through
 * {@link foldChildMeter}, called by the spawning executor on BOTH exits:
 *
 * - success: the child's result reports its run meter (tokens, cost, in/out,
 *   llmCalls), read with {@link spendOfChildResult};
 * - failure / interruption: there is no result, so the probe's hook captures
 *   the child's live meter by reference and {@link ChildSpendProbe.read}
 *   snapshots it (D-2026-10-29-CHILD-COST).
 *
 * Reading the meter itself (not `ctx.tokensUsed` at phase boundaries) means
 * spend inside a phase that fails mid-way still counts: the observable LLM
 * wrapper feeds the meter per call, before any phase returns.
 */
import { Effect, FiberRef } from "effect";
import type { ResultMetadata } from "@reactive-agents/core";
import {
  CurrentRunBudget,
  addRunSpend,
  type RunBudgetMeter,
  type RunBudgetSpend,
} from "@reactive-agents/reasoning";
import type { LifecycleHook } from "../../types.js";

export interface ChildSpendProbe {
  /** Lifecycle hooks to register on the child engine. They only observe. */
  readonly hooks: ReadonlyArray<LifecycleHook>;
  /** Snapshot of the child's run meter; zero when the hook has not run yet. */
  readonly read: () => RunBudgetSpend;
  /**
   * {@link foldChildMeter} at most once per child: the first call folds, later
   * calls fold nothing and return what the first folded. The executor calls it
   * on the settle exits AND when the awaiting fiber is interrupted (a
   * background child stopped at run end), so a child that already folded is
   * never counted twice.
   */
  readonly fold: (spend: RunBudgetSpend, release?: () => void) => Effect.Effect<RunBudgetSpend>;
}

/**
 * Build a probe. The child's meter is armed around its whole run and is one
 * object for that run, so one hook on the first phase (`bootstrap` before,
 * ahead of any LLM call) captures it. The hook runs on the child engine's
 * fiber, inside the child's `armRunBudget` scope, so the ambient meter it
 * reads IS the child's.
 */
export const makeChildSpendProbe = (): ChildSpendProbe => {
  let childMeter: RunBudgetMeter | null = null;
  const hook: LifecycleHook = {
    phase: "bootstrap",
    timing: "before",
    handler: (ctx) =>
      Effect.map(FiberRef.get(CurrentRunBudget), (meter) => {
        if (meter !== null) childMeter = meter;
        return ctx;
      }),
  };
  let folded: RunBudgetSpend | undefined;
  return {
    hooks: [hook],
    read: () => (childMeter === null ? { tokens: 0, cost: 0 } : { ...childMeter }),
    fold: (spend, release) =>
      Effect.suspend(() => {
        if (folded !== undefined) return Effect.succeed(folded);
        folded = spend;
        return foldChildMeter(spend, release);
      }),
  };
};

/**
 * A successful child's spend, from the run meter its result reports. The
 * child's `costComplete: false` (some child call had no known price) carries
 * into the parent's meter, so an unpriced child makes the parent's cost
 * incomplete too.
 */
export const spendOfChildResult = (
  md: (Partial<ResultMetadata> & { readonly costComplete?: boolean }) | undefined,
): RunBudgetSpend => ({
  tokens: md?.tokensUsed ?? 0,
  cost: md?.cost ?? 0,
  ...(md?.costComplete === false ? { costComplete: false } : {}),
  inputTokens: md?.inputTokens,
  outputTokens: md?.outputTokens,
  llmCalls: md?.llmCalls,
});

/**
 * Fold a child's spend into the parent's ambient run meter, exactly once per
 * child exit. No-op when no meter is armed. Returns the folded spend.
 */
export const foldChildMeter = (spend: RunBudgetSpend, release?: () => void): Effect.Effect<RunBudgetSpend> =>
  // `release` returns the child's strict-ceiling reservation in the same
  // uninterruptible step: the spend is now in the meter, so a sibling must not
  // also see it as reserved (sub-agent-strict-budget.ts).
  Effect.uninterruptible(
    addRunSpend(spend).pipe(
      Effect.zipRight(Effect.sync(() => release?.())),
      Effect.as(spend),
    ),
  );

/**
 * A FAILED child's spend. A child that fails (an error exit, an interruption,
 * or a `success: false` result) may have a call in flight that never reported
 * usage, so a failure that reports no LLM call cannot prove its spend is zero:
 * the spend is a lower bound (`costComplete: false`), the same treatment
 * `settleRunSpend` gives a run's own in-flight call (`UNKNOWN_SPEND`). A failed
 * child that did report calls keeps whatever completeness its meter recorded.
 */
export const failedChildSpend = (spend: RunBudgetSpend): RunBudgetSpend =>
  (spend.llmCalls ?? 0) === 0 ? { ...spend, costComplete: false } : spend;

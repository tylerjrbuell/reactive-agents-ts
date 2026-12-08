/**
 * Strict cost ceiling across delegation.
 *
 * A strict run (`.withBudget({ costLimit, strict: true })`) prices every model
 * call before it runs. A delegated child spends from the same allowance, so it
 * must run under a strict ceiling of its own: what the parent run has left at
 * spawn time. The child's spend folds back into the parent's meter on exit
 * (`child-spend-probe.ts`), so the parent's next check sees it.
 *
 * Both sub-agent kinds (`spawn-agent` and `.withAgentTool`) call
 * {@link resolveChildBudget} before building the child runtime; a refusal
 * returns the failed result of `refusedSpawnResult` (an observation, never a
 * throw). A parent with
 * no strict ceiling gets `{}` back: the child runs exactly as before.
 *
 * Limit: children of one `spawn-agents` batch each read the allowance before
 * any of them has spent, so a batch can together exceed the ceiling by up to
 * (children - 1) allowances. Each child is still held to its own.
 */
import { Effect, FiberRef } from "effect";
import { CurrentRunBudget } from "@reactive-agents/reasoning";
import type { RunBudgetArmLimits } from "../../engine/run-budget-arm.js";

/** What the spawn should do about the child's budget. */
export interface ChildBudgetDecision {
  /** The child's run budget: a strict ceiling of the parent's remaining allowance. Absent = unchanged. */
  readonly budgetLimits?: RunBudgetArmLimits;
  /** Set when the parent's allowance is spent: the spawn is refused. */
  readonly refusal?: string;
}

/**
 * The child's budget decision from the parent's armed limits and cost so far.
 * Pure: a parent without a strict `costLimit` yields `{}`.
 */
export const childBudgetDecision = (
  limits: RunBudgetArmLimits | null,
  spentCost: number,
): ChildBudgetDecision => {
  if (limits === null || limits.strict !== true || limits.costLimit === undefined) return {};
  const remaining = limits.costLimit - spentCost;
  if (remaining <= 0) {
    return {
      refusal:
        `Sub-agent not started: the run's strict cost ceiling ($${limits.costLimit.toFixed(4)}) is spent ` +
        `($${spentCost.toFixed(4)}). Answer with what you have.`,
    };
  }
  return { budgetLimits: { costLimit: remaining, strict: true } };
};

/**
 * {@link childBudgetDecision} for the spawning run: `limits` are the spawning
 * agent's own (`parentBudgetLimits` in the executor deps: the builder's for the
 * root, the child's strict ceiling for a nested spawn) and the spend is read
 * from the ambient run meter, which is that agent's own.
 */
export const resolveChildBudget = (limits: RunBudgetArmLimits | undefined): Effect.Effect<ChildBudgetDecision> =>
  Effect.map(FiberRef.get(CurrentRunBudget), (meter) => childBudgetDecision(limits ?? null, meter?.cost ?? 0));

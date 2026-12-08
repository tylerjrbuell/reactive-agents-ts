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
 * Batches: the n children of one `spawn-agents` call read the allowance
 * before any of them has spent, so each is given an equal share instead of
 * the whole remainder: `floor(remaining / n)` (to a millionth of a dollar), a
 * deterministic split whose shares sum to at most the remainder. A share that
 * floors to 0 refuses the spawn. With a `maxConcurrency` below n, a later
 * child reads a remainder the earlier ones already spent, so its share only
 * shrinks. A single spawn (n = 1) takes the whole remainder, as before.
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
 * The child's budget decision from the parent's armed limits and cost so far,
 * for one of `batchSize` children spawned together (default 1: the whole
 * remainder). Pure: a parent without a strict `costLimit` yields `{}`.
 */
export const childBudgetDecision = (
  limits: RunBudgetArmLimits | null,
  spentCost: number,
  batchSize = 1,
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
  if (batchSize <= 1) return { budgetLimits: { costLimit: remaining, strict: true } };
  const share = Math.floor((remaining * 1e6) / batchSize) / 1e6;
  if (share <= 0) {
    return {
      refusal:
        `Sub-agent not started: $${remaining.toFixed(4)} is left of the run's strict cost ceiling, too little ` +
        `to split across ${batchSize} sub-agents. Spawn fewer, or answer with what you have.`,
    };
  }
  return { budgetLimits: { costLimit: share, strict: true } };
};

/**
 * {@link childBudgetDecision} for the spawning run: `limits` are the spawning
 * agent's own (`parentBudgetLimits` in the executor deps: the builder's for the
 * root, the child's strict ceiling for a nested spawn) and the spend is read
 * from the ambient run meter, which is that agent's own.
 */
export const resolveChildBudget = (
  limits: RunBudgetArmLimits | undefined,
  batchSize = 1,
): Effect.Effect<ChildBudgetDecision> =>
  Effect.map(FiberRef.get(CurrentRunBudget), (meter) =>
    childBudgetDecision(limits ?? null, meter?.cost ?? 0, batchSize),
  );

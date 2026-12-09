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
 *
 * Concurrent children: calls that run in parallel (separate `spawn-agent`
 * calls, `.withAgentTool()` calls) also read before any has spent, so each
 * spawn reserves its budget from one per-run pool ({@link strictReservationsSlot}):
 * it gets min(its share, what no running child has reserved), and a spawn with
 * nothing left to reserve is refused. The reservation is released when the
 * spawning call's scope closes (after the child's spend is folded), returning
 * the unused part.
 */
import { Effect, FiberRef, type Scope } from "effect";
import { getRunSlot, runSlot } from "@reactive-agents/core/internal/run-scope";
import { CurrentRunBudget } from "@reactive-agents/reasoning";
import type { RunBudgetArmLimits } from "../../engine/run-budget-arm.js";

/** What the spawn should do about the child's budget. */
export interface ChildBudgetDecision {
  /** The child's run budget: a strict ceiling of the parent's remaining allowance. Absent = unchanged. */
  readonly budgetLimits?: RunBudgetArmLimits;
  /** Set when the parent's allowance is spent: the spawn is refused. */
  readonly refusal?: string;
  /**
   * Present when the spawn reserved budget. Returns the reservation to the pool;
   * idempotent. The executor calls it in the same step as the child's spend fold
   * (`foldChildMeter`), so a sibling never sees that spend both as spent and as
   * still reserved. The spawning scope's close calls it too (a child that never folded).
   */
  readonly release?: () => void;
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
  reservedCost = 0,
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
  // The batch split reads the remainder (the n children of one call are not yet
  // reserved when each decides); the reservation caps it at what running
  // children have not already set aside.
  const share = batchSize <= 1 ? remaining : Math.floor((remaining * 1e6) / batchSize) / 1e6;
  if (share <= 0) {
    return {
      refusal:
        `Sub-agent not started: $${remaining.toFixed(4)} is left of the run's strict cost ceiling, too little ` +
        `to split across ${batchSize} sub-agents. Spawn fewer, or answer with what you have.`,
    };
  }
  if (reservedCost <= 0) return { budgetLimits: { costLimit: share, strict: true } };
  const unreserved = Math.floor(((remaining - reservedCost) * 1e6)) / 1e6;
  if (unreserved <= 0) {
    return {
      refusal:
        `Sub-agent not started: the run's remaining strict cost allowance ($${remaining.toFixed(4)}) is already ` +
        `set aside for running sub-agents. Wait for one to finish, or answer with what you have.`,
    };
  }
  return { budgetLimits: { costLimit: Math.min(share, unreserved), strict: true } };
};

/**
 * One run's outstanding strict-ceiling reservations: the cost running children
 * were given at spawn and have not yet returned. A cell per run scope (a child
 * run resets it: its own children draw on its own ceiling).
 */
export interface StrictReservations {
  outstanding: number;
}

export const strictReservationsSlot = runSlot<StrictReservations>("runtime.strictReservations", {
  child: "reset",
  fresh: () => ({ outstanding: 0 }),
});

/**
 * {@link childBudgetDecision} for the spawning run: `limits` are the spawning
 * agent's own (`parentBudgetLimits` in the executor deps: the builder's for the
 * root, the child's strict ceiling for a nested spawn) and the spend is read
 * from the ambient run meter, which is that agent's own.
 */
export const resolveChildBudget = (
  limits: RunBudgetArmLimits | undefined,
  batchSize = 1,
): Effect.Effect<ChildBudgetDecision, never, Scope.Scope> =>
  Effect.gen(function* () {
    const meter = yield* FiberRef.get(CurrentRunBudget);
    const pool = yield* getRunSlot(strictReservationsSlot);
    const decision = childBudgetDecision(limits ?? null, meter?.cost ?? 0, batchSize, pool.outstanding);
    const given = decision.budgetLimits?.costLimit;
    if (given === undefined) return decision;
    pool.outstanding += given;
    // Reserve in the same synchronous step as the read, so a sibling deciding
    // next sees it. `remaining` already excludes a child's folded spend, so the
    // reservation must be returned when that spend folds (`release`, called by
    // `foldChildMeter`), not only when the caller's scope closes: between the two
    // a sibling would be refused or short-changed by spend counted twice.
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      pool.outstanding = Math.max(0, pool.outstanding - given);
    };
    yield* Effect.addFinalizer(() => Effect.sync(release));
    return { ...decision, release };
  });

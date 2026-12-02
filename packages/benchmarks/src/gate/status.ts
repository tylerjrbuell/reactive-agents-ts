// File: src/gate/status.ts — the run-status regression rule, on counts.
//
// One home for the rule both lift-gate modes apply (whole-run `gate.ts`,
// adaptive `adaptive.ts`): the candidate's rate of some run-status class rose
// over the baseline's by at least a threshold, pooled over a tier and per task.
// The whole-run gate counts runs that ended non-success; the adaptive gate
// counts runs whose end status contradicts their grade. Thresholds are the
// pre-declared 2026-11-13 ones in `types.ts`.
import {
  DEFAULT_STATUS_REGRESSION_PP,
  DEFAULT_STATUS_REGRESSION_RUNS,
  DEFAULT_TASK_STATUS_MIN_RUNS,
  DEFAULT_TASK_STATUS_REGRESSION_RATE,
  type LiftPolicy,
} from "./types.js";

/** Runs carrying an end status, and how many of them fall in the class under test. */
export interface StatusCounts {
  readonly observed: number;
  readonly hits: number;
}

/** The status-guard thresholds of a {@link LiftPolicy} (all optional; defaults in `types.ts`). */
export type StatusPolicy = Pick<
  LiftPolicy,
  "maxStatusRegressionPp" | "minStatusRegressionRuns" | "taskStatusRegressionRate" | "minTaskStatusRuns"
>;

/** Pooled read of one tier. */
export interface PooledStatusRead {
  /** Candidate hit rate minus the baseline's, in points. */
  readonly deltaPp: number;
  /** Candidate hits above what the baseline rate predicts. */
  readonly excessRuns: number;
  /** `deltaPp` and `excessRuns` both reach the policy thresholds. */
  readonly regresses: boolean;
}

/**
 * Pooled run-status read: undefined when either arm has no status-bearing run
 * (the guard stays silent rather than guess).
 */
export function pooledStatusRegression(
  b: StatusCounts,
  c: StatusCounts,
  policy: StatusPolicy = {},
): PooledStatusRead | undefined {
  if (b.observed === 0 || c.observed === 0) return undefined;
  const baseRate = b.hits / b.observed;
  const deltaPp = (c.hits / c.observed - baseRate) * 100;
  const excessRuns = c.hits - baseRate * c.observed;
  return {
    deltaPp,
    excessRuns,
    regresses:
      deltaPp >= (policy.maxStatusRegressionPp ?? DEFAULT_STATUS_REGRESSION_PP) &&
      excessRuns >= (policy.minStatusRegressionRuns ?? DEFAULT_STATUS_REGRESSION_RUNS),
  };
}

/**
 * Per-task run-status read: the candidate hits in (nearly) all its runs and its
 * rate exceeds the SAME task's baseline rate by the policy rate, so a task where
 * the class is already normal at baseline (an abstention task) stays quiet.
 */
export function taskStatusRegresses(b: StatusCounts, c: StatusCounts, policy: StatusPolicy = {}): boolean {
  const rate = policy.taskStatusRegressionRate ?? DEFAULT_TASK_STATUS_REGRESSION_RATE;
  const minRuns = policy.minTaskStatusRuns ?? DEFAULT_TASK_STATUS_MIN_RUNS;
  if (b.observed < minRuns || c.observed < minRuns) return false;
  const delta = c.hits / c.observed - b.hits / b.observed;
  return c.hits >= Math.ceil(rate * c.observed) && delta >= rate;
}

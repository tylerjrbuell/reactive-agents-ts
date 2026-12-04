/**
 * How a run's iteration count is worded. The count is the framework's `metadata.iterations`
 * (one per model call, summed over every pass and approval-resume leg, the figure the
 * iteration cap spends). Never feed it a per-leg row count or the reasoning step count
 * (`metadata.stepsCount`): those are different, usually larger or smaller numbers.
 */

/** The iterations a run used and, when known, the cap it ran under. */
export interface IterationCount {
  /** `metadata.iterations`: model calls the run spent. */
  readonly iterations?: number | undefined;
  /** The configured iteration cap (`maxIterations`). */
  readonly maxIterations?: number | undefined;
}

const whole = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/**
 * `3 iterations`, `1 iteration`, or `10 of 10 iterations` when the cap is known and the count
 * does not pass it (a plan-sized budget raise can: then the bare count is the honest figure).
 * `undefined` when no count is known.
 */
export function iterationsLabel(count: IterationCount): string | undefined {
  const { iterations, maxIterations } = count;
  if (!whole(iterations)) return undefined;
  if (whole(maxIterations) && iterations <= maxIterations) return `${iterations} of ${maxIterations} iterations`;
  return `${iterations} iteration${iterations === 1 ? "" : "s"}`;
}

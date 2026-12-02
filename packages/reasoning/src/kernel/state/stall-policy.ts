/**
 * Stall policy shapes carried on `KernelInput.stallPolicy` (kernel-state.ts
 * re-exports them). `StallPolicy` and `DEFAULT_STALL_POLICY` moved out of the
 * pinned kernel-state.ts shell (2026-12-02); added here: `stallThreshold`, its
 * exclusion from `DEFAULT_STALL_POLICY` (it has no constant default) and
 * {@link stallThresholdInForce}.
 */

/**
 * Stall / no-progress policy — bounds wasted iterations when the model ignores
 * required-tool nudges. A nudge is "ignored" when the set of still-missing
 * required tools did not shrink since the previous nudge (the model made no
 * progress toward the requirement). Tunable via `.withStallPolicy()`; sensible
 * defaults apply when unset.
 */
export interface StallPolicy {
  /**
   * Consecutive IGNORED required-tool nudges tolerated before the harness
   * fast-escalates (delivers accumulated artifacts, else fails) instead of
   * repeating the nudge up to the full `maxRequiredToolNudges` cap. Default 2.
   * A model that ignores the same nudge twice will keep ignoring it — escalate.
   */
  readonly ignoredNudgeTolerance?: number;
  /**
   * When true (default), a repeated nudge ESCALATES its wording (stronger,
   * count-aware directive) instead of repeating verbatim — a verbatim repeat the
   * model already ignored is wasted. When false, the nudge text is stable.
   */
  readonly escalateNudgeContent?: boolean;
  /**
   * Stall threshold: consecutive iterations without new deliverable output
   * before the kernel's stall handling acts (a required-tool nudge, or
   * delivering the artifacts gathered so far). A whole number >= 1; fractions
   * are floored, values below 1 and non-finite values are ignored. When set it
   * is used as is, whether or not a reactive controller is present and under
   * every horizon profile. Unset: 4 with a reactive controller (it gives the
   * controller's early stop room to act first) and 2 without; under the
   * long-horizon profile max(4, 10% of maxIterations) and max(2, 10% of
   * maxIterations). See {@link stallThresholdInForce}.
   */
  readonly stallThreshold?: number;
}

/** Defaults for {@link StallPolicy} — applied when the field or sub-fields are unset. */
export const DEFAULT_STALL_POLICY: Required<Omit<StallPolicy, "stallThreshold">> = {
  ignoredNudgeTolerance: 2,
  escalateNudgeContent: true,
};

/** Stall threshold with a reactive controller, when `stallThreshold` is unset and no horizon profile applies. */
export const DEFAULT_STALL_THRESHOLD_WITH_CONTROLLER = 4;

/** Stall threshold without a reactive controller, when `stallThreshold` is unset and no horizon profile applies. */
export const DEFAULT_STALL_THRESHOLD = 2;

/**
 * The stall threshold a run uses. Precedence: a valid configured
 * `policy.stallThreshold` > the long-horizon profile's scaled value > the
 * default (4 with a reactive controller, 2 without). Pure.
 */
export function stallThresholdInForce(
  policy: Pick<StallPolicy, "stallThreshold"> | undefined,
  controllerActive: boolean,
  horizon?: { readonly stallThreshold: number; readonly stallThresholdRI: number },
): number {
  const configured = policy?.stallThreshold;
  if (configured !== undefined && Number.isFinite(configured) && configured >= 1) return Math.floor(configured);
  return controllerActive
    ? (horizon?.stallThresholdRI ?? DEFAULT_STALL_THRESHOLD_WITH_CONTROLLER)
    : (horizon?.stallThreshold ?? DEFAULT_STALL_THRESHOLD);
}

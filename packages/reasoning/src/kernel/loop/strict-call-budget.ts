// File: src/kernel/loop/strict-call-budget.ts
/**
 * The strict cost ceiling's per-call verdict (`.withBudget({ costLimit, strict: true })`).
 *
 * The plain run budget is checked against spend so far, so a run can end one
 * full model call over its `costLimit`. A strict budget prices the call BEFORE
 * it starts: worst case = priced input estimate + `maxTokens` at the output
 * rate. Decision rule (stated before measuring):
 *
 * - worst case fits the remaining allowance: send the call unchanged;
 * - otherwise lower `maxTokens` to what fits, when at least
 *   {@link MIN_STRICT_OUTPUT_TOKENS} fit;
 * - otherwise refuse (`nothing-fits`): the run ends `budget_exceeded`;
 * - no known price for the model, or earlier spend of unknown price: refuse
 *   (`unknown-price`). A ceiling cannot be stated without a price.
 *
 * Pure arithmetic. The wiring (input estimate, price lookup, refusal write) is
 * `capabilities/reason/strict-call-gate.ts` for the kernel think call (state)
 * and `kernel/direct-call-strict-gate.ts` for direct calls (run meter).
 */

/** Fewest output tokens worth a model call; under this the run ends instead. */
export const MIN_STRICT_OUTPUT_TOKENS = 64;

/**
 * Output size assumed for a call with no `maxTokens` (provider default). The
 * strict verdict lowers it to an explicit `maxTokens` when this does not fit.
 */
export const UNBOUNDED_OUTPUT_ASSUMPTION_TOKENS = 64_000;

/** Input-estimate safety factor: the estimator is a heuristic, a ceiling must not trust it exactly. */
export const STRICT_INPUT_MARGIN = 1.1;

/** Worst-case USD per 1M tokens for one call. */
export interface StrictCallRates {
  /** The dearest rate the prompt can bill at (uncached input, cache write, long-context tier). */
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
}

/** What {@link strictCallVerdict} reads. */
export interface StrictCallArgs {
  readonly costLimit: number;
  /** Run spend so far, USD. */
  readonly spendUsd: number;
  /** `false` once any earlier call had no known price: `spendUsd` is then a lower bound. */
  readonly spendComplete: boolean;
  /** Estimated prompt tokens, before {@link STRICT_INPUT_MARGIN}. */
  readonly inputTokens: number;
  /** The request's `maxTokens`; `undefined` = provider default (unbounded). */
  readonly requestedMaxTokens: number | undefined;
  /** `undefined` = unknown price. */
  readonly rates: StrictCallRates | undefined;
}

/** The verdict for one call. */
export type StrictCallVerdict =
  | { readonly kind: "fits"; readonly worstCaseUsd: number }
  | {
      readonly kind: "lowered";
      readonly maxTokens: number;
      readonly requestedMaxTokens: number | undefined;
      readonly worstCaseUsd: number;
    }
  | { readonly kind: "nothing-fits"; readonly projectedUsd: number }
  | { readonly kind: "unknown-price"; readonly reason: "model" | "spend" };

/**
 * A strict budget's refusal, recorded on `state.meta.strictBudgetRefusal` by
 * the kernel call gate (or on the run meter's `strictRefusal` by
 * `direct-call-strict-gate.ts`). `budgetSignalOfState` reads it as an exceeded budget, so the
 * next iteration's pre-call check ends the run through the Arbitrator
 * (`budget_exceeded`, `BudgetExhausted` published, one termination owner).
 */
export interface StrictBudgetRefusal {
  readonly reason: "nothing-fits" | "unknown-price-model" | "unknown-price-spend";
  readonly costLimit: number;
  /** Spend plus the cheapest viable call, USD (absent for an unknown price). */
  readonly projectedUsd?: number;
}

/** The refusal a non-sending verdict stands for; `undefined` when the call may go. */
export function refusalOfVerdict(verdict: StrictCallVerdict, costLimit: number): StrictBudgetRefusal | undefined {
  if (verdict.kind === "nothing-fits") return { reason: "nothing-fits", costLimit, projectedUsd: verdict.projectedUsd };
  if (verdict.kind === "unknown-price") {
    return { reason: verdict.reason === "model" ? "unknown-price-model" : "unknown-price-spend", costLimit };
  }
  return undefined;
}

const PER_MILLION = 1_000_000;

/** Price one call's worst case. */
const worstCase = (inputTokens: number, maxTokens: number, rates: StrictCallRates): number =>
  (inputTokens * rates.inputPerMillion + maxTokens * rates.outputPerMillion) / PER_MILLION;

/** Decide one call against the remaining cost allowance. Pure. */
export function strictCallVerdict(args: StrictCallArgs): StrictCallVerdict {
  const { rates, costLimit, spendUsd, requestedMaxTokens } = args;
  if (rates === undefined) return { kind: "unknown-price", reason: "model" };
  if (!args.spendComplete) return { kind: "unknown-price", reason: "spend" };
  const input = Math.ceil(args.inputTokens * STRICT_INPUT_MARGIN);
  const remaining = costLimit - spendUsd;
  const assumed = requestedMaxTokens ?? UNBOUNDED_OUTPUT_ASSUMPTION_TOKENS;
  const full = worstCase(input, assumed, rates);
  if (full <= remaining) return { kind: "fits", worstCaseUsd: full };

  const room = remaining - worstCase(input, 0, rates);
  let affordable = rates.outputPerMillion > 0 ? Math.floor((room * PER_MILLION) / rates.outputPerMillion) : assumed;
  // Floating-point guard: step down until the priced worst case is within the allowance.
  // A free output rate has no rounding to correct (the output term is 0), so it skips the loop.
  if (rates.outputPerMillion > 0) {
    while (affordable > 0 && worstCase(input, affordable, rates) > remaining) affordable -= 1;
  }
  if (room < 0 || affordable < MIN_STRICT_OUTPUT_TOKENS) {
    return { kind: "nothing-fits", projectedUsd: spendUsd + worstCase(input, MIN_STRICT_OUTPUT_TOKENS, rates) };
  }
  const maxTokens = Math.min(affordable, assumed);
  return {
    kind: "lowered",
    maxTokens,
    requestedMaxTokens,
    worstCaseUsd: worstCase(input, maxTokens, rates),
  };
}

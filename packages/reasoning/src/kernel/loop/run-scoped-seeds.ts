/**
 * run-scoped-seeds.ts — the run-scoped state a strategy switch carries across
 * the kernel reinit.
 *
 * The runner seeds these once before the loop; they describe the run, not one
 * strategy pass. `initialKernelState` starts an empty meta bag, so each name
 * here is the single list a switch reads. A new run-scoped seed is added to the
 * matching list; `seam-run-scoped-seeds.test.ts` fails on any meta key that is
 * neither listed here nor classified per-pass there.
 */

import type { KernelState } from "../state/kernel-state.js";

/** `KernelState["meta"]` keys that survive a strategy switch (set only when present). */
export const RUN_SCOPED_META_KEYS = [
  "runContract",
  "postConditions",
  "budgetLimits",
  "runBudgetMeter",
  "runBudgetLimits",
  "nominatedTools",
  "numCtxHighWater",
] as const satisfies readonly (keyof KernelState["meta"])[];

/** Cumulative spend fields, carried (not summed) because the reinit state starts at zero. */
export const RUN_SCOPED_SPEND_FIELDS = [
  "tokens",
  "inputTokens",
  "outputTokens",
  "cost",
  "llmCalls",
] as const satisfies readonly (keyof KernelState)[];

/** Top-level `KernelState` context fields carried when present. */
export const RUN_SCOPED_CONTEXT_FIELDS = [
  "environmentContext",
  "skillsContext",
] as const satisfies readonly (keyof KernelState)[];

/** Copy `keys` from `source`, skipping keys whose value is `undefined` when `skipUndefined`. */
export function pickKeys<T extends object, K extends keyof T>(
  source: T,
  keys: readonly K[],
  skipUndefined: boolean,
): Partial<Pick<T, K>> {
  const picked: Partial<Pick<T, K>> = {};
  for (const key of keys) {
    if (skipUndefined && source[key] === undefined) continue;
    picked[key] = source[key];
  }
  return picked;
}

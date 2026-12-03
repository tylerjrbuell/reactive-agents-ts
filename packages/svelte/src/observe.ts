// packages/svelte/src/observe.ts
import { runCost as coreRunCost, runSteps as coreRunSteps, type RunState, type StepEntry } from "@reactive-agents/ui-core";

export type { StepEntry } from "@reactive-agents/ui-core";

/**
 * The run's cost so far (`{ tokens, usd }`, zero before the first cost event). The value is
 * ui-core's `runCost`.
 *
 * @example
 * ```svelte
 * <span>{runCost($run).tokens} tokens</span>
 * ```
 */
export function runCost(state: RunState): { tokens: number; usd: number } {
  return coreRunCost(state);
}

/**
 * The run's step timeline (tool calls, thoughts, iteration markers, in stream order). The rows are
 * ui-core's `runSteps`: a finished tool call is one row, not a started row and a completed row.
 *
 * @example
 * ```svelte
 * {#each runSteps($run) as step}<li data-kind={step.kind}>{step.label}</li>{/each}
 * ```
 */
export function runSteps(state: RunState): readonly StepEntry[] {
  return coreRunSteps(state);
}

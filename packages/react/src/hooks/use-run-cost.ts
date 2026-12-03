import { runCost, type RunState } from "@reactive-agents/ui-core";

/**
 * The run's cost so far (`{ tokens, usd }`, zero before the first cost event). The value is
 * ui-core's `runCost`, which returns the same object until the cost changes, so it is safe as a
 * dependency of an effect or a memo.
 *
 * @example
 * ```tsx
 * const { state } = useRun({ endpoint: "/api/agent" });
 * const { tokens, usd } = useRunCost(state);
 * ```
 */
export function useRunCost(state: RunState): { tokens: number; usd: number } {
  return runCost(state);
}

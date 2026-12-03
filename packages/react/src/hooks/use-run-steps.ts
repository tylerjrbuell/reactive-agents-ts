import { useMemo } from "react";
import { runSteps, type RunState, type StepEntry } from "@reactive-agents/ui-core";

export type { StepEntry } from "@reactive-agents/ui-core";

/**
 * The run's step timeline (tool calls, thoughts, iteration markers, in stream order), recomputed
 * when the run's events change. The rows are ui-core's `runSteps`: a finished tool call is one row.
 *
 * @example
 * ```tsx
 * const { state } = useRun({ endpoint: "/api/agent" });
 * const steps = useRunSteps(state);
 * return <ol>{steps.map((s, i) => <li key={i}>{s.label}</li>)}</ol>;
 * ```
 */
export function useRunSteps(state: RunState): readonly StepEntry[] {
  // `runSteps` reads only `state.events`, so the events array is the whole dependency.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => runSteps(state), [state.events]);
}

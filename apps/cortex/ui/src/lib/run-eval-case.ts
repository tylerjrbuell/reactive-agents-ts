/**
 * The run header's "Save as eval case" action: when it is offered and, when off, why. The case input is
 * the run's own task (`AgentStarted.task`; the server reads the same event for a run with no launch
 * snapshot), and the expected output is written in the shared drawer (`SaveEvalCaseDrawer`, the flow
 * chat's "Save as eval case" uses). Pure.
 */
import { runTaskClippedOf, runTaskOf, type RunViewEvent } from "./run-view.js";

export interface EvalCaseAction {
  readonly disabled: boolean;
  /** Why the action is off (shown as its tooltip); empty when on. */
  readonly reason: string;
}

/** Whether a run can become an eval case now. `settled`: the run has ended (not live, paused or waiting). */
export function evalCaseAction(input: { readonly settled: boolean; readonly events: readonly RunViewEvent[]; readonly hasLaunch: boolean }): EvalCaseAction {
  if (!input.settled) return { disabled: true, reason: "Available once the run has finished." };
  if (input.hasLaunch) return { disabled: false, reason: "" };
  if (runTaskClippedOf(input.events)) return { disabled: true, reason: "The task was clipped when recorded, so it cannot be pinned." };
  if (runTaskOf(input.events) === undefined) return { disabled: true, reason: "This run recorded no task input." };
  return { disabled: false, reason: "" };
}

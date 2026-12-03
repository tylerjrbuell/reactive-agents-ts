/**
 * killswitch-stop.ts — a run a compose killswitch stopped ends failed.
 *
 * A killswitch (`budgetLimit()`, `timeoutAfter()`, `maxIterations()`,
 * `watchdog()`, `requireApprovalFor()`) aborts the run from a phase hook. Its
 * default verb, `stop`, used to end the run `done` with whatever output the
 * state held, and the terminal steps then assembled the last tool result as
 * the answer: a budget-stopped run reported success with a raw tool result as
 * its answer.
 *
 * A killswitch fires only while the loop is still running (before a think, or
 * during an act), so the model never had an accepted final answer when it
 * fired: a model answer the exit gate accepted ends the loop before the next
 * hook can run. The stop therefore means the run hit a limit before its work
 * was done. It ends `failed`, like `.withBudget()`'s in-kernel budget stop
 * (`budget_exceeded`) and like the `terminate` verb; the output is dropped and
 * the strategy mint writes the cause (the stop and what was attempted) on
 * `result.error`. The raw `terminatedBy` (`budget-limit:…`, `timeout-after:…`)
 * is kept, so the stop stays classifiable downstream.
 *
 * A custom hook's reason-less stop (`killswitch:stop`) and any other hook
 * reason are left alone (`isKillswitchLimitReason`).
 */
import { transitionState, type KernelState } from "../state/kernel-state.js";
import { isKillswitchLimitReason } from "./terminate-reason.js";

/** The `killswitch-stop` terminal step: a `done` run a compose killswitch stopped becomes `failed`. Pure. */
export function applyKillswitchStop(state: KernelState): KernelState {
  if (state.status !== "done" || !isKillswitchLimitReason(state.meta.terminatedBy)) return state;
  return transitionState(state, { status: "failed" });
}

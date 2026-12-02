// File: src/kernel/loop/budget-pre-call.ts
/**
 * The run-budget check before a kernel think call.
 *
 * A run budget (`.withBudget({ tokenLimit | costLimit })`) is enforced before
 * every think call: once the run's spend has reached a declared limit, no
 * further model call starts. The overshoot is therefore at most the one call
 * that crossed the limit.
 *
 * Before this check the budget pre-guard ran only inside `arbitrate()`, which
 * runs only when an exit is proposed (a final answer, an early stop). A run
 * that keeps calling tools never proposes one, so it ran on to the iteration
 * cap: a $0.08 cap let ten $0.045 calls through.
 *
 * One derivation: the spend and limits come from {@link budgetSignalOfState}
 * (the run meter when armed, else the kernel's own `state.tokens`/`state.cost`),
 * the same reading the Arbitrator's pre-guard and the terminal `BudgetExhausted`
 * publish use. The run ends through the Arbitrator (its budget pre-guard
 * dominates every intent and records the failed terminal verdict), handed to
 * the exit gate as a harness-authority exit, so `terminatedBy` is
 * `budget_exceeded` and the terminal pipeline publishes `BudgetExhausted`.
 */
import { Effect } from "effect";
import type { KernelInput, KernelState } from "../state/kernel-state.js";
import { budgetSignalOfState } from "../capabilities/decide/budget-signal.js";
import { arbitrateAndApplyWithBudgetEmit, arbitrationContextFromState } from "../capabilities/decide/arbitrator.js";
import { proposeHarnessExit, type ExitDisposition } from "./exit-gate.js";

/**
 * End the run before the next think call when its budget is spent, or return
 * `null` (no limits declared, or spend still under every limit).
 */
export function proposeBudgetExitBeforeThink(args: {
  readonly state: KernelState;
  readonly input: KernelInput;
  readonly taskId: string;
}): Effect.Effect<ExitDisposition | null, never, never> {
  return Effect.gen(function* () {
    const { state, input, taskId } = args;
    if (budgetSignalOfState(state)?.status !== "exceeded") return null;
    // The budget pre-guard decides regardless of intent; the cap intent carries
    // the current output so a draft the model already wrote is kept.
    const ended = yield* arbitrateAndApplyWithBudgetEmit({
      state,
      intent: { kind: "max-iterations", output: state.output ?? "" },
      ctx: arbitrationContextFromState(state, input),
      taskId,
      extraMeta: { terminalSite: "budget-pre-call" },
    });
    return proposeHarnessExit(ended, { proposedBy: "harness", end: { via: "arbitrated" } });
  });
}

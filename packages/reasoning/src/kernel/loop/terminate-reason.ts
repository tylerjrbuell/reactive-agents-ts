/**
 * loop/terminate-reason.ts — Leaf type module for the kernel termination
 * reason surface.
 *
 * Extracted from `terminate.ts` (GH #184, cycle break) so the
 * `runner-helpers/deliverable.ts` ↔ `terminate.ts` import cycle is severed:
 * `deliverable.ts` only needed the `TerminateReason` TYPE from `terminate.ts`,
 * while `terminate.ts` needs the `commitDeliverable` RUNTIME function from
 * `deliverable.ts`. Hoisting the shared type to this dependency-free leaf lets
 * both files import the type from here without the mutual edge.
 *
 * This module imports NOTHING — keep it that way so it stays a true leaf.
 */

/**
 * Enumerable union of kernel-emitted termination reason codes (R23 surface).
 * Sources: runner.ts `terminate()` callers, arbitrator.ts `applyTermination()`
 * literal `terminatedBy` values, oracle-decision passthrough reasons, and
 * dispatcher intermediates observed on `state.meta.terminatedBy`. Templated
 * reasons (`controller_early_stop:<reason>`, `loop_detected:<reason>`) are
 * omitted — callers should prefix-match. Enforces only `TerminateOptions.reason`;
 * `Verdict.terminatedBy` in arbitrator.ts is still `string` (followup).
 */
export type TerminateReason =
  | "low_delta_guard" | "switching_exhausted" | "harness_deliverable"
  | "harness_synthesis"
  | "oracle_forced" | "loop_graceful" | "budget_exceeded" | "max_iterations"
  | "kernel_error" | "controller_signal_veto" | "loop_detected_with_veto"
  | "end_turn" | "final_answer_tool" | "final_answer" | "llm_end_turn"
  | "content_stable" | "final_answer_regex" | "entropy_converged"
  | "dispatcher-early-stop"
  // User-initiated stop via the RunController checkpoint (P1 mission 2B —
  // routed through terminate() so the stop-checkpoint path stops bypassing the
  // single-owner termination + output-writer invariants).
  | "stop_requested"
  // User-initiated HARD terminate() via the RunController checkpoint (FM-5,
  // Phase 4 Task 4). Distinct from "stop_requested" so the raw
  // `state.meta.terminatedBy` channel doesn't mislabel a hard abort as a
  // graceful stop; both narrow to the same public "end_turn" terminatedBy
  // via `deriveTerminatedBy`'s whitelist (no public-surface change).
  | "terminate_requested"
  // Durable HITL (Phase D): the act capability gated a flagged tool call and
  // paused the run for human approval. A NON-FAILURE terminal reason — the
  // terminal post-condition gate passes it through (a paused run has
  // intentionally not met its post-conditions and must not be demoted to
  // `failed`). The engine detects this reason to persist `awaiting-approval`.
  | "awaiting-approval"
  // Durable pause (Task 9): the act capability intercepted a
  // `request_user_input` tool call and paused the run for a human answer.
  // Mirrors `awaiting-approval` exactly — a NON-FAILURE terminal reason;
  // Task 10 persists/resumes it via `state.meta.awaitingInteractionFor`.
  | "awaiting-interaction"
  // O3: model honestly declined — cannot ground a response or a required input
  // is unavailable. Non-failure terminal (goalAchieved=false, success=false but
  // not a crash). Task 5 (legitimacy gate) + Task 6 (forced path) extend this.
  | "abstained"
  // E3 (meta-loop Phase 5a): the pace-terminal actuator forced a final generous
  // synthesis when the run hit the terminal budget band (burnRatio ≥ 0.95),
  // pre-empting the `budget_exceeded` cliff that would DISCARD the answer (audit
  // 05-#1). A NON-FAILURE terminal reason: the terminal post-condition gate
  // passes it through (a partial-but-real answer ships instead of being nulled),
  // and `deriveTerminatedBy` narrows it to `end_turn` → honest `goalAchieved`
  // unknown (never a false success). Set only under the long-horizon profile.
  | "budget_terminal"
  // W4.3 (plan 4.3): a controller early-stop (RI dispatcher, flat trajectory at
  // confidence 0) was refused as success because the frozen contract still had
  // unsatisfied requirements / ungrounded required tools. The runner's §7.5
  // abstention path converts it to the honest terminal; the raw reason records
  // WHY the early-stop was not allowed to preempt coverage.
  | "controller_early_stop_ungrounded"
  // F2 (text-tool-call root cause): the model kept emitting tool-call-shaped
  // text that could not be resolved, even with tools withheld. Honest terminal
  // (never the raw JSON as the answer); narrows to `end_turn`.
  | "tool_call_unresolved"
  | "thinking_runaway";

/**
 * The two templated reason families (Phase 3 vocabulary closure). Producers:
 * `reactiveControllerEarlyStopEvaluator` ("controller_early_stop: <reason>"),
 * the arbitrator's controller-early-stop / loop-detected intent branches, and
 * the dispatcher intermediates. Consumers prefix-match.
 */
export type TemplatedTerminateReason =
  | `controller_early_stop:${string}`
  | `loop_detected:${string}`;

/**
 * Everything a kernel Verdict may carry as `terminatedBy` — the R23 closed
 * vocabulary. `Verdict.terminatedBy` (arbitrator.ts) is constrained to this;
 * the oracle-decision passthrough site carries the one documented narrow cast
 * (evaluator reason vocabulary is closed over this union — see
 * arbitrator.ts oracle-decision branch).
 */
export type RawTerminatedBy = TerminateReason | TemplatedTerminateReason;

/**
 * True when a raw `terminatedBy` names a person's stop request (`stop_requested`
 * graceful, `terminate_requested` hard). The run ended before its work was done
 * and kept its answer so far: an honest PARTIAL, never a success
 * (`resolveCompletionStatus`, the mint's user-stop envelope).
 */
export function isUserStopReason(terminatedBy: unknown): boolean {
  return terminatedBy === "stop_requested" || terminatedBy === "terminate_requested";
}

/**
 * True when a raw `terminatedBy` names a durable pause (`awaiting-approval` /
 * `awaiting-interaction`). A paused run ends `status:"done"` with a pause
 * sentinel as its output, but it has produced no answer: observers must not
 * be told it did (no `FinalAnswerProduced`).
 */
export function isDurablePauseReason(terminatedBy: unknown): boolean {
  return terminatedBy === "awaiting-approval" || terminatedBy === "awaiting-interaction";
}


/**
 * Structural stand-in for `KernelState["status"]`. Declared locally so this
 * module stays a true leaf (see header) — the two unions are pinned equal by
 * `terminate-reason.leaf.test.ts`.
 */
export type KernelStatusLike =
  | "thinking"
  | "acting"
  | "observing"
  | "done"
  | "failed"
  | "evaluating";

/**
 * The closed public narrowing of a kernel terminal reason — the kernel copy of
 * core's `TerminatedBy` schema literal (`packages/core/src/types/result.ts`).
 */
export type NarrowedTerminatedBy =
  | "final_answer"
  | "final_answer_tool"
  | "max_iterations"
  | "end_turn"
  | "llm_error"
  | "abstained"
  | "guard_stop"
  | "budget_exceeded";

/**
 * Raw reasons that name a HARNESS GUARD stopping the run before the iteration
 * cap: loop detection, stall / low progress, oracle force, strategy-switch
 * exhaustion, controller vetoes, unresolvable tool-call text. On a not-done
 * (failed) state these narrow to `"guard_stop"` instead of `"max_iterations"`
 * so a loop stop at iteration 3 of 10 never tells the user it hit the cap.
 * Raw `budget_exceeded` is not a guard stop: it has its own label.
 *
 * WHITELIST, deliberately (same error-asymmetry as the `final_answer`
 * whitelist below): a miss falls through to the pre-existing `max_iterations`
 * label (the old behaviour, an under-claim of precision), never to a new
 * mislabel. True cap/budget exits (`max_iterations`, `budget_exceeded`, the
 * killswitch families `budget-limit:` / `max-iterations:`), the reason-less
 * `killswitch:` sentinel, `kernel_error` and an absent raw reason keep
 * `max_iterations`. Killswitch guard families (`isKillswitchGuardReason`:
 * `timeout-after:` / `watchdog:` / `require-approval-for:`) are guard stops.
 */
const GUARD_STOP_REASONS: ReadonlySet<string> = new Set<TerminateReason>([
  "loop_graceful",
  "low_delta_guard",
  "oracle_forced",
  "switching_exhausted",
  "controller_signal_veto",
  "loop_detected_with_veto",
  "controller_early_stop_ungrounded",
  "dispatcher-early-stop",
  "tool_call_unresolved",
  "thinking_runaway",
]);

const GUARD_STOP_PREFIXES: readonly string[] = ["loop_detected:", "controller_early_stop:"];

/** True for the templated families (`controller_early_stop:*`, `loop_detected:*`): a harness controller's stop. */
export const isTemplatedTerminateReason = (raw: string): raw is TemplatedTerminateReason =>
  GUARD_STOP_PREFIXES.some((p) => raw.startsWith(p));

/**
 * Compose killswitch reason families (`killswitchTerminatedBy`, phase-hooks.ts)
 * that stop a run for a reason OTHER than its iteration cap or budget: a
 * wall-clock timeout, a no-progress watchdog, a denied approval. 2026-11-18:
 * these used to narrow to `max_iterations` (a `timeoutAfter("50ms")` stop
 * claimed the iteration cap). `max-iterations:` and `budget-limit:` are true
 * cap / budget exits and stay off this list; so does the reason-less
 * `killswitch:<verb>` sentinel (unknown cause, whitelist under-claims).
 */
const KILLSWITCH_GUARD_PREFIXES: readonly string[] = [
  "timeout-after:",
  "watchdog:",
  "require-approval-for:",
  "hook-failure:",
];

/** True for a compose killswitch stop that is neither a cap nor a budget exit (list above). */
export function isKillswitchGuardReason(raw: string | undefined): boolean {
  return raw !== undefined && KILLSWITCH_GUARD_PREFIXES.some((p) => raw.startsWith(p));
}

/**
 * Every compose killswitch reason family: the cap and budget exits
 * (`max-iterations:`, `budget-limit:`) plus the guard families above. A run a
 * killswitch stopped hit a limit; it never finished its work, so it ends
 * failed (the `killswitch-stop` terminal step). The reason-less
 * `killswitch:<verb>` sentinel is not on this list: a custom hook with no
 * reason may be a deliberate "enough, ship it" stop, so its cause is unknown.
 */
const KILLSWITCH_LIMIT_PREFIXES: readonly string[] = ["budget-limit:", "max-iterations:", ...KILLSWITCH_GUARD_PREFIXES];

/** True for a stop by a compose killswitch (a cap, budget, timeout, watchdog or denied approval). */
export function isKillswitchLimitReason(raw: unknown): boolean {
  return typeof raw === "string" && KILLSWITCH_LIMIT_PREFIXES.some((p) => raw.startsWith(p));
}

/** True when a raw kernel reason names a harness guard stop (whitelist above). */
export function isGuardStopReason(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  return GUARD_STOP_REASONS.has(raw) || isTemplatedTerminateReason(raw) || isKillswitchGuardReason(raw);
}

/**
 * Derive the canonical `terminatedBy` + raw open-string channel from a kernel
 * state's `meta.terminatedBy` + `status` pair.
 *
 * Returns BOTH:
 *   - `terminatedBy`: the closed 7-value enum used by `ReActKernelResult.terminatedBy`
 *   - `rawTerminatedBy?`: the raw `state.meta.terminatedBy` string, preserved
 *     so dynamic killswitch reasons (e.g. `"budget-limit:tokens:1/0"`) survive
 *     the narrowing for downstream observability.
 *
 * `rawTerminatedBy` is OMITTED (not set to `undefined`) when the source is
 * absent, so spread-based consumers don't pollute their result with
 * `{ rawTerminatedBy: undefined }`.
 *
 * Narrowing to `"final_answer"` is WHITELIST-gated (DEFECT 3, 2026-05-31):
 * only genuine model-answer reasons — `final_answer`, `final_answer_regex`,
 * `content_stable`, `entropy_converged` — map to `"final_answer"`. Any other
 * `status === "done"` (harness/give-up reasons such as
 * `controller_early_stop:*`, `low_delta_guard`, `oracle_forced`,
 * `harness_deliverable`, `loop_graceful`, killswitch cut-offs, etc.) narrows
 * to `"end_turn"`, NOT `"final_answer"`. The old catch-all `done → final_answer`
 * was a codified lie: it forced `deriveGoalAchieved` to return `true` on FAILED
 * runs (the observed `success:false` + `goalAchieved:true` incoherence).
 * `end_turn` yields an honest `goalAchieved` null ("unknown") instead of the lie.
 * A whitelist miss under-claims (honest, loud); a blacklist miss would
 * over-claim (silent lie) — so whitelist is the chosen error-asymmetry.
 *
 * A NOT-done state (failed) whose raw reason is a whitelisted harness guard
 * (`isGuardStopReason`) narrows to `"guard_stop"`; every other not-done state
 * keeps the `"max_iterations"` fallback, except raw `"budget_exceeded"`, which
 * narrows to `"budget_exceeded"`. Same outcome class (goal not achieved); only
 * the label stops claiming an iteration-cap exit. The killswitch `budget-limit:`
 * family keeps `"max_iterations"` (not changed here).
 *
 * Pure / synchronous / no Effect — exported for unit testability.
 */
export function deriveTerminatedBy(state: { meta: { terminatedBy?: unknown }; status: KernelStatusLike }): {
  terminatedBy: NarrowedTerminatedBy;
  rawTerminatedBy?: string;
} {
  const rawTerminatedBy =
    typeof state.meta.terminatedBy === "string" ? state.meta.terminatedBy : undefined;
  const terminatedBy: NarrowedTerminatedBy =
    rawTerminatedBy === "llm_error"
      ? "llm_error"
      : rawTerminatedBy === "final_answer_tool"
        ? "final_answer_tool"
        : rawTerminatedBy === "abstained"
          ? "abstained"
          : rawTerminatedBy === "end_turn" || rawTerminatedBy === "llm_end_turn"
            ? "end_turn"
            : rawTerminatedBy === "max_iterations" // exit-gate cap handoff ends `done`; still a cap exit
              ? "max_iterations"
            : rawTerminatedBy === "final_answer" ||
                rawTerminatedBy === "final_answer_regex" ||
                rawTerminatedBy === "content_stable" ||
                rawTerminatedBy === "entropy_converged"
              ? "final_answer"
              : state.status === "done"
                ? "end_turn"
                : rawTerminatedBy === "budget_exceeded"
                  ? "budget_exceeded"
                  : isGuardStopReason(rawTerminatedBy)
                    ? "guard_stop"
                    : "max_iterations";
  return rawTerminatedBy !== undefined
    ? { terminatedBy, rawTerminatedBy }
    : { terminatedBy };
}

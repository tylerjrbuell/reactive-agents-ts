/**
 * The completion-gap check: the one home for "the task names a tool family
 * (an MCP server, or a built-in verb like 'write to a file') that the run never
 * called". Two exit sites read it: the final-answer guard chain on a plain
 * answer turn (`reason/think-guards.ts` `guardCompletionGaps`) and the
 * `final-answer` tool's hard gate (`act/act.ts`).
 *
 * Plan posture rule (small-model regression report 2026-12-02, C11): a run in
 * plan posture records a plan and is withheld every capability tool
 * (`policy/run-posture.ts`), so a gap names a tool the posture withholds. The
 * gap is not a refusal there: the plan is the deliverable, as `loop/open-work.ts`
 * already rules for the requested write (592310aee). Before this, gemma4:e4b
 * plan runs had a complete plan refused with "Task mentions notion but no
 * notion/* tool was called" in 3 of 5 runs.
 *
 * Observability: every decision with gaps emits one `completion-gap` guard
 * event (activity key `guard:completion-gap:redirect` when the exit is
 * refused, `guard:completion-gap:warn` with `cause: "plan-posture"` when the
 * posture skipped it).
 */
import { Effect } from "effect";
import { detectCompletionGaps, matchesAllowedTool } from "@reactive-agents/tools";
import type { KernelInput } from "../../state/kernel-state.js";
import type { ReasoningStep } from "../../../types/index.js";
import { isPlanPosture } from "../../policy/run-posture.js";
import { emitGuardFired } from "../../utils/diagnostics.js";

/** Trace `guard` name of the completion-gap decision (activity key `guard:completion-gap:<outcome>`). */
export const COMPLETION_GAP_GUARD = "completion-gap";

/** Why gaps that were found did not refuse the exit. */
export type CompletionGapSkipCause = "plan-posture";

/** Which exit the check ran at: a plain answer turn, or the `final-answer` tool. */
export type CompletionGapSite = "answer-turn" | "final-answer-tool";

/**
 * The completion gaps that refuse this exit: empty when there are none, or
 * when the run is in plan posture (then the skip is recorded). Emits the
 * `completion-gap` guard event whenever gaps were found. Callers check their
 * own preconditions (iteration budget, prior attempts) first, so a non-empty
 * result always means the exit is refused.
 */
export function blockingCompletionGaps(args: {
  readonly input: KernelInput;
  readonly toolsUsed: ReadonlySet<string>;
  readonly steps: readonly ReasoningStep[];
  readonly at: { readonly taskId: string; readonly iteration: number; readonly site: CompletionGapSite };
}): Effect.Effect<readonly string[]> {
  const { input, at } = args;
  const rawSchemas = input.allToolSchemas ?? input.availableToolSchemas ?? [];
  const callableSchemas =
    input.allowedTools !== undefined
      ? input.allowedTools.length === 0
        ? []
        : rawSchemas.filter(
            (s) =>
              matchesAllowedTool(s.name, input.allowedTools!) ||
              input.requiredTools?.includes(s.name) === true,
          )
      : rawSchemas;
  const gaps = detectCompletionGaps(input.task, args.toolsUsed, callableSchemas, args.steps);
  if (gaps.length === 0) return Effect.succeed([]);
  const cause: CompletionGapSkipCause | undefined = isPlanPosture(input) ? "plan-posture" : undefined;
  return emitGuardFired({
    taskId: at.taskId,
    iteration: at.iteration,
    guard: COMPLETION_GAP_GUARD,
    outcome: cause === undefined ? "redirect" : "warn",
    reason:
      cause === undefined
        ? `completion gaps refuse the exit: ${gaps.length}`
        : "completion gaps not enforced: plan posture records the plan; the tools are withheld in this run",
    metadata: { site: at.site, gaps, ...(cause !== undefined ? { cause } : {}) },
  }).pipe(Effect.as(cause === undefined ? gaps : []));
}

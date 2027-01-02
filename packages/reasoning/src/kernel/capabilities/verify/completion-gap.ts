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
import {
  GUARD_OBSERVATION_TAG,
  HARNESS_PSEUDO_TOOLS,
  META_TOOLS,
} from "../../state/kernel-constants.js";
import { isPlanPosture } from "../../policy/run-posture.js";
import { emitGuardFired } from "../../utils/diagnostics.js";

/** Trace `guard` name of the completion-gap decision (activity key `guard:completion-gap:<outcome>`). */
export const COMPLETION_GAP_GUARD = "completion-gap";

/** Why gaps that were found did not refuse the exit. */
export type CompletionGapSkipCause = "plan-posture" | "substantive-tools-executed";

/** Which exit the check ran at: a plain answer turn, or the `final-answer` tool. */
export type CompletionGapSite = "answer-turn" | "final-answer-tool";

function countSuccessfulDomainToolCalls(steps: readonly ReasoningStep[]): number {
  let count = 0;
  for (const step of steps) {
    if (step.type !== "observation") continue;
    if (step.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) continue;
    const obs = step.metadata?.observationResult as
      | { readonly success?: boolean; readonly toolName?: string; readonly notExecuted?: boolean }
      | undefined;
    if (obs?.success !== true || obs.notExecuted === true) continue;
    const name = obs.toolName;
    if (typeof name !== "string" || name.length === 0) continue;
    if (META_TOOLS.has(name) || HARNESS_PSEUDO_TOOLS.has(name)) continue;
    count++;
  }
  return count;
}

/**
 * The completion gaps that refuse this exit: empty when there are none, when
 * the run is in plan posture, or when real domain tools already succeeded in
 * this run (speculative prose heuristics emit `warn`, never hard-rejecting a
 * tool-backed answer). Emits the `completion-gap` guard event whenever gaps
 * were found. Callers check their own preconditions (iteration budget, prior
 * attempts) first, so a non-empty result always means the exit is refused.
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
  const successfulToolCalls = countSuccessfulDomainToolCalls(args.steps);
  const cause: CompletionGapSkipCause | undefined = isPlanPosture(input)
    ? "plan-posture"
    : successfulToolCalls > 0
      ? "substantive-tools-executed"
      : undefined;
  return emitGuardFired({
    taskId: at.taskId,
    iteration: at.iteration,
    guard: COMPLETION_GAP_GUARD,
    outcome: cause === undefined ? "redirect" : "warn",
    reason:
      cause === undefined
        ? `completion gaps refuse the exit: ${gaps.length}`
        : cause === "plan-posture"
          ? "completion gaps not enforced: plan posture records the plan; the tools are withheld in this run"
          : `completion gaps not enforced: ${successfulToolCalls} real domain tool call(s) already succeeded in this run`,
    metadata: {
      site: at.site,
      gaps,
      ...(cause !== undefined ? { cause } : {}),
      ...(cause === "substantive-tools-executed" ? { successfulToolCalls } : {}),
    },
  }).pipe(Effect.as(cause === undefined ? gaps : []));
}

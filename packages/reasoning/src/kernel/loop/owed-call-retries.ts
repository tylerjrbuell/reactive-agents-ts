// File: src/kernel/loop/owed-call-retries.ts
//
// When does the exit gate stop demanding an owed tool call? After the tool has
// failed REPEATED_FAILED_ATTEMPTS times with different arguments and never
// succeeded: the model tried to correct the call and the tool still refused it,
// so a third identical-in-kind retry is not a plan. The gate then accepts an
// answer that says plainly the action was not done (the claimed-action check
// still denies an answer that claims it was).
//
// Trace 01M917YZ: the model retried a create tool with invalid schemas for six
// iterations until the iteration cap ended the run. A rule, not a hint.
//
// Reads steps only. Calls that never ran (`notExecuted`) and harness-authored
// observations (`GUARD_OBSERVATION_TAG`) are not attempts. Pure.
import type { ReasoningStep } from "../../types/index.js";
import { GUARD_OBSERVATION_TAG } from "../state/kernel-constants.js";
import { toolCallArgsKey } from "../capabilities/reflect/tool-failure-streak.js";

/** Failed attempts with differing arguments after which an owed call is no longer demanded. */
export const REPEATED_FAILED_ATTEMPTS = 2;

/**
 * True when `tool` failed at least {@link REPEATED_FAILED_ATTEMPTS} times, each
 * time with different arguments, and no call of it ever succeeded.
 */
export function owedCallRetriedWithChangedArgs(steps: readonly ReasoningStep[], tool: string): boolean {
  const argsOfCall = new Map<string, string>();
  for (const s of steps) {
    if (s.type === "action" && s.metadata?.toolCall !== undefined) {
      argsOfCall.set(s.metadata.toolCall.id, toolCallArgsKey(s.metadata.toolCall.arguments));
    }
  }
  const failedKeys = new Set<string>();
  for (const s of steps) {
    const r = s.metadata?.observationResult;
    if (s.type !== "observation" || r === undefined || r.toolName !== tool) continue;
    if (s.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) continue;
    if (r.success === true) return false;
    if (r.notExecuted === true) continue;
    const key = argsOfCall.get(s.metadata?.toolCallId ?? "");
    if (key !== undefined) failedKeys.add(key);
  }
  return failedKeys.size >= REPEATED_FAILED_ATTEMPTS;
}

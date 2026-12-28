/**
 * Pure helpers for `act/guard.ts` keeping per-target repetition counting and
 * repeat-refusal compaction modular and under the file-size ceiling.
 */
import type { ToolCallSpec } from "@reactive-agents/tools";
import type { ReasoningStep } from "../../../types/index.js";
import { GUARD_OBSERVATION_TAG } from "../../state/kernel-constants.js";
import { observationForAction } from "../sense/step-utils.js";
import type { GuardOutcome } from "./guard.js";

/**
 * Count prior non-failed ran calls to `tc.name` that share `target`.
 */
export function countNonFailedTargetCalls(
  ran: ReadonlyArray<{ readonly step: ReasoningStep; readonly index: number }>,
  steps: readonly ReasoningStep[],
  tc: ToolCallSpec,
  target: string,
  targetSignatureOf: (toolName: string, args: Record<string, unknown> | undefined) => string | undefined,
  isFailedObs: (obs: ReasoningStep | undefined) => boolean,
): number {
  let count = 0;
  for (const { step, index } of ran) {
    const stepTc = step.metadata?.toolCall as { name?: string; arguments?: Record<string, unknown> } | undefined;
    if (stepTc?.name !== tc.name || targetSignatureOf(tc.name, stepTc.arguments) !== target) continue;
    if (isFailedObs(observationForAction(steps, index))) continue;
    count++;
  }
  return count;
}

/**
 * True when `(tc.name, canonicalArgs)` already has a prior guard refusal
 * observation (`GUARD_OBSERVATION_TAG`) in `steps`.
 */
export function hasPriorGuardRefusal(
  steps: readonly ReasoningStep[],
  tc: ToolCallSpec,
  signatureOf: (name: string, args: unknown) => string,
): boolean {
  const sig = signatureOf(tc.name, tc.arguments);
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.type !== "action") continue;
    const stepTc = step.metadata?.toolCall as { name?: string; arguments?: unknown } | undefined;
    if (!stepTc?.name || signatureOf(stepTc.name, stepTc.arguments) !== sig) continue;
    const obs = observationForAction(steps, i);
    if (obs?.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) return true;
  }
  return false;
}

/** Concise 1-line warning for repeated identical guard refusals (keeps first refusal full). */
export function compactRepeatRefusal(
  tc: ToolCallSpec,
  guard: string,
  detail?: Readonly<Record<string, unknown>>,
): GuardOutcome {
  return {
    pass: false,
    guard,
    observation: `⚠️ Repeat refusal: ${tc.name} was already refused with these arguments; try a different tool/arguments or answer now.`,
    ...(detail === undefined ? {} : { detail: { ...detail, repeatRefusalCompacted: true } }),
  };
}

/** Longest target label a repetition refusal quotes. */
const TARGET_LABEL_MAX = 80;

/**
 * The target a refused repeat hit: its label (`path` for `file-edit`, else
 * target signature), how many ran calls hit it, and the 1-based step of the
 * latest ran call with identical canonical arguments.
 */
export function findRepeatedTarget(
  ran: ReadonlyArray<{ readonly step: ReasoningStep; readonly index: number }>,
  tc: ToolCallSpec,
  targetSignatureOf: (toolName: string, args: Record<string, unknown> | undefined) => string | undefined,
  signatureOf: (name: string, args: unknown) => string,
): { readonly label: string; readonly targetCalls: number; readonly identicalStep?: number } | undefined {
  const args = tc.arguments as Record<string, unknown> | undefined;
  const target = targetSignatureOf(tc.name, args);
  if (target === undefined) return undefined;
  const sig = signatureOf(tc.name, tc.arguments);
  let targetCalls = 0;
  let identicalStep: number | undefined;
  for (const { step, index } of ran) {
    const stepTc = step.metadata?.toolCall as { name?: string; arguments?: Record<string, unknown> } | undefined;
    if (stepTc?.name !== tc.name || targetSignatureOf(tc.name, stepTc.arguments) !== target) continue;
    targetCalls++;
    if (signatureOf(stepTc.name, stepTc.arguments) === sig) identicalStep = index + 1;
  }
  const raw = tc.name === "file-edit" && typeof args?.path === "string" ? args.path : target;
  const label = raw.length > TARGET_LABEL_MAX ? `${raw.slice(0, TARGET_LABEL_MAX)}…` : raw;
  return identicalStep === undefined ? { label, targetCalls } : { label, targetCalls, identicalStep };
}

/** Concise 1-line replay for repeated identical duplicate-guard refusals. */
export function compactRepeatDuplicateReplay(
  tc: ToolCallSpec,
  guard: string,
  duplicateTag: string,
): GuardOutcome {
  return {
    pass: false,
    guard,
    observation: `⚠️ Repeat refusal: ${tc.name} already succeeded with these arguments [${duplicateTag}]; try a different tool/arguments or answer now.`,
    replay: true,
  };
}

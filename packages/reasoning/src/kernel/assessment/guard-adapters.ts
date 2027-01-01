// File: src/kernel/assessment/guard-adapters.ts
// Pure guard-side readers of the cached RunAssessment (state.meta.assessment).

import { TERMINAL_META_TOOLS } from "@reactive-agents/core";
import type { RunAssessment } from "./assess.js";
import { isMetaTool } from "./progress-arbiter.js";
import { transitionState, type KernelInput, type KernelState } from "../state/kernel-state.js";

declare module "../state/kernel-state.js" {
  interface KernelMeta {
    /** Consecutive refused-only act passes whose stall hold was granted (capped at MAX_CONSECUTIVE_REFUSED_STALL_HOLDS). */
    readonly consecutiveRefusedStallHolds?: number;
  }
}

/** Maximum consecutive refused-only act passes that may hold the stall counter. */
export const MAX_CONSECUTIVE_REFUSED_STALL_HOLDS = 2;

/**
 * ABLATION SEAM (2026-07-26). The evidence-delta reset is opt-in behind the
 * long-horizon profile by design (see LIFT-GATE DISCIPLINE above) — promoting it
 * to default-on requires the per-task-class lift rule, and the lift rule
 * requires a measurement. This env var is how the bench builds the candidate
 * arm: a `HarnessVariant` sets it via `config.env`, which `runSession` applies
 * for the duration of that arm and restores after (the generalised VERIFIER_ENV
 * pattern, `benchmarks/src/runner.ts`).
 *
 * Unset (every production run, every test) → `horizonActive` alone decides, so
 * behaviour is byte-identical to before this seam existed. It is deliberately
 * NOT a public wither: it exists to be measured, not shipped.
 */
const EVIDENCE_RESET_ENV = "REACTIVE_AGENTS_EVIDENCE_DELTA_RESET";

/**
 * Is the evidence-delta reset live for this run? The ONE place the gate is
 * decided, so the profile flag and the ablation override cannot drift apart
 * across the predicates below.
 */
function evidenceResetActive(horizonActive: boolean): boolean {
  return horizonActive || process.env[EVIDENCE_RESET_ENV] === "1";
}

/**
 * Guard 3 (stall-deliverable staleness; low_delta moved to the default-on
 * {@link evidenceProgress} 2026-12-01):
 * a successful NEW gather is PROGRESS. When the profile is on and this
 * iteration produced new substantive evidence (`evidenceDelta > 0`), a low
 * token delta / no-new-artifact iteration must NOT accrue toward an exit or
 * stall counter — the model is making real progress, just not writing a file
 * yet. OFF → `false` (the counter increments exactly as before).
 */
export function assessmentShowsEvidenceProgress(
  horizonActive: boolean,
  assessment: RunAssessment | undefined,
): boolean {
  return evidenceResetActive(horizonActive) && (assessment?.evidenceDelta ?? 0) > 0;
}

/**
 * The ONE run-progress predicate the soft stops share (forced-finish census
 * 2026-12-01): the run is producing evidence when the arbiter's
 * `evidenceDelta` is positive in the current OR the previous iteration. Meta,
 * harness-authored and repeated-identity results are already excluded by the
 * arbiter (assess.ts). The 2-iteration window is needed because low_delta and
 * the RI near-cap early stop run after think and before act, where the
 * current iteration has not acted yet. Every path; no profile gate. No
 * assessment (no compiled contract) → `false`.
 */
export function evidenceProgress(state: { readonly meta: { readonly assessment?: RunAssessment } }): boolean {
  const a = state.meta.assessment;
  return a !== undefined && (a.evidenceDelta > 0 || a.previousEvidenceDelta > 0);
}

/**
 * Guard 1 (audit 02-#3, low_delta) counter step. Returns the NEXT
 * consecutive-low-delta count: a low-delta pass accrues, unless the run is
 * making evidence progress (`progressing`, from {@link evidenceProgress}) —
 * a terse model that keeps producing new evidence is progressing, not
 * stalling, so its small token delta must not accrue toward the low-delta
 * exit. Default on every path since 2026-12-01 (census: 8 of 17 fires landed
 * during progress, 7 harmful).
 */
export function nextLowDeltaCount(prev: number, lowDelta: boolean, progressing: boolean): number {
  return lowDelta && !progressing ? prev + 1 : 0;
}

/**
 * Guard 1 (low_delta) on a durable resume (`input.resumeState`): the streak
 * counts consecutive passes of THIS run, so a resumed run starts it at 0.
 * Carried over, the stopped run's stalled passes ended the resume on its first
 * pass, before its tool call ran (gate attempt 5 B5, 2026-11-19;
 * kernel/state/resume-epoch.ts). Returns `state` by identity otherwise.
 */
export function resetResumedStreaks(state: KernelState, input: Pick<KernelInput, "resumeState">): KernelState {
  if (input.resumeState === undefined || (state.consecutiveLowDeltaCount ?? 0) === 0) return state;
  return transitionState(state, { consecutiveLowDeltaCount: 0 });
}

/**
 * A model escalation (`loop/model-escalation-seam.ts`) starts the stronger model
 * with fresh progress streaks: the stalled-iteration count and the low-delta
 * count restart at 0, so distress the weaker model produced cannot stop it.
 * Mutates the pass scope it is given (the seam's one write path for both).
 */
export function restartDistressStreaks(scope: { state: KernelState; consecutiveStalled: number }): void {
  scope.consecutiveStalled = 0;
  scope.state = transitionState(scope.state, {
    consecutiveLowDeltaCount: 0,
    ...(scope.state.meta.consecutiveRefusedStallHolds !== undefined
      ? { meta: { ...scope.state.meta, consecutiveRefusedStallHolds: 0 } }
      : {}),
  });
}

/**
 * Terminal meta tools: calling one is a COMPLETION PROPOSAL, not bookkeeping
 * churn, so a pass that only attempts to finish is not exempt from the stall
 * count (a model repeatedly proposing a rejected finish is genuinely stalled).
 */

/**
 * Is one tool call stall-EXEMPT — a non-terminal META tool (bookkeeping churn
 * the stall counter must neither count nor reset on)? The single predicate
 * {@link isMetaOnlyPass} and the stall guard's `metaCallsExcluded` share.
 */
export function isStallExemptTool(toolName: string | undefined): boolean {
  return isMetaTool(toolName) && toolName !== undefined && !TERMINAL_META_TOOLS.has(toolName);
}

/**
 * Plan 9 Phase 2a (audit F-E): is this think/act pass META-ONLY — every tool
 * call it made (act pass: `executed`) or queued (think pass ending in
 * `acting`: `queued`, read only when nothing executed) is a non-terminal META
 * tool (todo, brief, pulse, checkpoint, recall, find, ...; the same META class
 * the progress arbiter refuses to credit as evidence)? A pass with no tool call
 * at all (idle prose) is NOT meta-only — it stays a stall. Pure, deterministic:
 * reads tool names the pass's own action steps / pending calls already carry.
 */
export function isMetaOnlyPass(
  executed: readonly string[],
  queued: readonly { readonly name: string }[] | undefined,
): boolean {
  const names = executed.length > 0 ? executed : (queued ?? []).map((q) => q.name);
  return names.length > 0 && names.every(isStallExemptTool);
}

/**
 * Is this act pass REFUSED-ONLY: at least one call a guard refused with no
 * data (`refused`, see `guardRefusedCalls` in iterate-refusal-refund-seam.ts),
 * and every other call it made (`executed` minus `refused`, duplicates
 * matched one for one) a stall-exempt META tool? The iteration then HOLDS the
 * stall count like a meta-only one ({@link nextStalledCount} `refusedOnly`):
 * the harness's own refusal is not the model's lack of progress. Guard no-harm audit 2026-12-02, run
 * 01M8TDZ0EZ5GWDAGN663K1BEPE: two per-coin searches `repetition_guard`
 * refused counted as stalls, and the stall exit handed off with 8 iterations
 * left and the owed write untried. Pure.
 */
export function isRefusedOnlyPass(executed: readonly string[], refused: readonly string[]): boolean {
  if (refused.length === 0) return false;
  const left = [...executed];
  for (const name of refused) {
    const at = left.indexOf(name);
    if (at >= 0) left.splice(at, 1);
  }
  return left.every(isStallExemptTool);
}

/**
 * Guard 3 (stall-deliverable staleness) counter step. Returns the next
 * consecutive-stalled count:
 *   - New deliverable artifact, horizon evidence progress, or a healthy `ok: true`
 *     tool turn with new evidence resets the counter to 0.
 *   - Refused-only act pass takes back its think pass's charge (capped).
 *   - Meta-only pass or distinct-command syntax retry after failure holds the count.
 */
export function nextStalledCount(
  prev: number,
  artifactDelta: number,
  horizonActive: boolean,
  assessment: RunAssessment | undefined,
  metaOnly = false,
  refusedOnly = false,
  refusedHoldStreak = 0,
  healthyEvidenceTurn = false,
  distinctArgRetry = false,
): number {
  const evidenceProgress = assessmentShowsEvidenceProgress(horizonActive, assessment);
  if (artifactDelta > 0 || evidenceProgress || healthyEvidenceTurn) return 0;
  if (refusedOnly && refusedHoldStreak < MAX_CONSECUTIVE_REFUSED_STALL_HOLDS) return Math.max(0, prev - 1);
  if (metaOnly || distinctArgRetry) return prev;
  return prev + 1;
}

/**
 * Advance the consecutive refused-only stall-hold streak. Resets on new
 * artifacts/evidence or a non-exempt executed tool; holds across the think
 * sub-pass (`actingPending`) and meta-only passes.
 */
export function nextRefusedStallHoldStreak(args: {
  readonly prev: number;
  readonly artifactDelta: number;
  readonly horizonActive: boolean;
  readonly assessment: RunAssessment | undefined;
  readonly metaOnly: boolean;
  readonly refusedOnly: boolean;
  readonly actingPending: boolean;
  readonly executedToolsCount: number;
  readonly healthyEvidenceTurn?: boolean;
}): number {
  if (
    args.artifactDelta > 0 ||
    assessmentShowsEvidenceProgress(args.horizonActive, args.assessment) ||
    args.healthyEvidenceTurn === true
  ) {
    return 0;
  }
  if (args.refusedOnly) return args.prev + 1;
  if (args.actingPending || args.metaOnly) return args.prev;
  return args.executedToolsCount > 0 ? 0 : args.prev;
}

/**
 * Guard 5 (audit 02-#6, required-tool nudge "ignored"): a GATHERING-phase
 * iteration that did not call the required (usually terminal write) tool is not
 * "ignoring" the nudge — the run is legitimately still collecting inputs before
 * it can produce. When on and the assessment says the run is gathering, callers
 * must not count the iteration as an ignored nudge. OFF → `false`.
 */
export function assessmentIsGatheringPhase(
  horizonActive: boolean,
  assessment: RunAssessment | undefined,
): boolean {
  return horizonActive && assessment?.phase === "gather";
}

/**
 * Guard 2 (audit 02-#2, controller veto) + Guard 6 (audit 02-#5 / H6, RI
 * early-stop): the SYNTHESIS endgame must not be amputated. When on and the run
 * has reached the synthesize phase (all deterministic requirements met, the
 * model is composing the answer), a would-be veto/early-stop must stand down —
 * confiscating the endgame is exactly the long-horizon failure the sweep found.
 * OFF → `false`.
 */
export function assessmentIsSynthesizePhase(
  horizonActive: boolean,
  assessment: RunAssessment | undefined,
): boolean {
  return horizonActive && assessment?.phase === "synthesize";
}

/**
 * Guard 4 (audit 02-#11, F3 error-class arg-sensitivity): the trailing failure
 * streak is VARYING its arguments (`health.failureArgVariety > 1`) — the model
 * is exploring different fixes, not blindly repeating one malformed call — so an
 * arg-INSENSITIVE "repeated identical failure" class would misfire and yank the
 * model off a productive search. When on and args are varying, callers suppress
 * the immediate F3 redirect. OFF → `false`.
 */
export function assessmentFailuresAreArgVarying(
  horizonActive: boolean,
  assessment: RunAssessment | undefined,
): boolean {
  return horizonActive && (assessment?.health.failureArgVariety ?? 0) > 1;
}

/**
 * Think phase — act-or-answer, adaptive mode (`actOrAnswer: "adaptive"`).
 *
 * Adaptive default-on (wiki/Decisions/2026-12-02-adaptive-default-on.md): a
 * mechanism acts only on an observed failure class, and a measured harm
 * pattern narrows its predicate. Adaptive mode is the retry mode (it fires
 * only after an observed no-call stall: a prose reply while tool work is
 * outstanding, act-or-answer.ts `shouldActOrAnswer`), plus two stand-downs,
 * each from a named harm in the seeded A/B
 * (wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/README.md):
 *
 *  - `deliverable-draft`: the stalled reply already IS the content of a write
 *    the run owes (qwen3:14b rw-2: the analysis written in chat; the forced
 *    `file-write` committed that draft, where the unforced run's next-iteration
 *    write steer let the model write a better one). See {@link isDeliverableDraft}.
 *  - `abstention-supported`: the stalled reply declines because an input is
 *    missing, and a tool result in this run already said "not found"
 *    (ab-trap-5: forcing re-reads a file the task is built to lack). See
 *    {@link abstentionSupported}. A decline with no such tool result is NOT
 *    supported by evidence (cogito declined "no permission" before any read):
 *    the retry still fires, and its one read is what makes the decline honest.
 *
 * Every rule is deterministic, reads only the reply and the run's steps, and
 * never names a model. Adaptive mode never forces a first request (that is
 * `"proactive"`) and never reads the per-model calibration (that is `"auto"`).
 *
 * Record: a stand-down emits one `guard-fired` event under its own guard name
 * ({@link ACT_OR_ANSWER_STAND_DOWN}, outcome `pass`, `reason` = the
 * stand-down), so `guard: "act-or-answer"` events stay a count of activations.
 */
import type { ReasoningStep } from "../../../types/index.js";
import type { KernelInput, KernelState } from "../../state/kernel-state.js";
import type { RequirementBasis } from "../../contract/requirement-basis.js";
import { looksLikeHonestDecline } from "../decide/abstention-detection.js";
import { isToolGateRefusal } from "../../utils/observation-helpers.js";
import { deliverableTextOf } from "./assistant-turn.js";
import { unresolvedThoughtSet } from "../reflect/unresolved-steps.js";
import { missingRequired } from "../verify/requirement-state.js";
import { executedOutcomes } from "../../loop/runner-helpers/tool-health.js";
const PERMANENT_ERROR = /\bENOENT\b|no such file|not found|does not exist|\b404\b/i;
const MIN_FAILED_CALLS = 2;

/** Guard name of the event a stand-down emits (activations keep `act-or-answer`). */
export const ACT_OR_ANSWER_STAND_DOWN = "act-or-answer-stand-down";

/**
 * Minimum trimmed reply length, in characters, for a reply to count as a
 * deliverable draft. A plan or a one-line promise ("I will now write the
 * file") stays well under it; the rw-2 chat draft is about 800.
 */
export const DRAFT_MIN_CHARS = 400;

/** Why adaptive mode stood down. */
export type AdaptiveStandDown = "deliverable-draft" | "abstention-supported";

/** Outstanding items that are a write the run owes (act-or-answer.ts `outstandingToolWork` labels). */
const isOwedWrite = (item: string): boolean => item.startsWith("artifact:") || item.startsWith("write:");

/** True when a tool ran this run and returned a successful result (a gate refusal never ran). */
function hasToolEvidence(steps: readonly ReasoningStep[]): boolean {
  return steps.some(
    (s) => s.type === "observation" && s.metadata?.observationResult?.success === true && !isToolGateRefusal(s),
  );
}

/**
 * True when the stalled reply is the deliverable's content for a write the
 * run owes, so forcing a call would commit a draft the write steer would
 * otherwise have the model revise. All of:
 *  - the reply is substantial: at least {@link DRAFT_MIN_CHARS} characters,
 *    and not a decline;
 *  - the outstanding work names an owed write (`artifact:<path>` or
 *    `write:<target>`), so the reply's purpose is that write's content;
 *  - no listed input is unread (`input:<name>`): the draft is not ahead of
 *    its sources;
 *  - a tool returned a successful result this run: the draft rests on
 *    evidence (a long reply before any result is a plan or a guess, and the
 *    forced call is the rescue).
 * Pure.
 */
export function isDeliverableDraft(reply: string, outstanding: readonly string[], steps: readonly ReasoningStep[]): boolean {
  const text = reply.trim();
  return (
    text.length >= DRAFT_MIN_CHARS &&
    !looksLikeHonestDecline(text) &&
    outstanding.some(isOwedWrite) &&
    !outstanding.some((item) => item.startsWith("input:")) &&
    hasToolEvidence(steps)
  );
}

/**
 * True when the run's evidence supports the reply's abstention: the reply
 * declines because an input is missing (`looksLikeHonestDecline`: inability
 * wording, no figure of its own) and a tool result this run failed with a
 * not-found error (ENOENT, 404, "not found", "does not exist"). Pure.
 */
export function abstentionSupported(reply: string, steps: readonly ReasoningStep[]): boolean {
  if (!looksLikeHonestDecline(reply)) return false;
  return steps.some(
    (s) => s.type === "observation" && s.metadata?.observationResult?.success === false && PERMANENT_ERROR.test(s.content),
  );
}

/**
 * The stand-down for a stall adaptive mode would otherwise answer with the
 * forced retry, or `undefined` (the retry runs). Abstention first: a decline
 * is never a draft. Pure.
 */
export function adaptiveStandDown(
  reply: string,
  outstanding: readonly string[],
  steps: readonly ReasoningStep[],
): AdaptiveStandDown | undefined {
  if (abstentionSupported(reply, steps)) return "abstention-supported";
  if (isDeliverableDraft(reply, outstanding, steps)) return "deliverable-draft";
  return undefined;
}

export interface HonestDecline {
  readonly text: string;
  readonly missing: readonly string[];
}

function callsDropped(state: KernelState, at: number): boolean {
  if ((state.meta.pendingNativeToolCalls?.length ?? 0) === 0) return false;
  return !state.steps.slice(at + 1).some((s) => s.type === "action");
}

function latestTextAfterEvidence(state: KernelState): string | undefined {
  const shaped = unresolvedThoughtSet(state.steps);
  for (let i = state.steps.length - 1; i >= 0; i--) {
    const step = state.steps[i]!;
    if (step.type === "observation" && step.metadata?.observationResult?.success === true) return undefined;
    if (step.type !== "thought" || shaped.has(step)) continue;
    if ((step.metadata?.assistantTurn?.callIds.length ?? 0) > 0 && !callsDropped(state, i)) continue;
    const text = deliverableTextOf(step).trim();
    if (text.length > 0) return text;
  }
  return undefined;
}

function failedWithPermanentError(state: KernelState, tool: string): boolean {
  let seen = false;
  for (const step of state.steps) {
    if (step.type !== "observation") continue;
    const result = step.metadata?.observationResult;
    if (result?.toolName !== tool || result.success !== false) continue;
    if (!PERMANENT_ERROR.test(step.content)) return false;
    seen = true;
  }
  return seen;
}

function neverSucceededAmong(state: KernelState, missing: readonly string[]): readonly string[] | undefined {
  if (missing.length === 0) return undefined;
  const outcomes = executedOutcomes(state.steps);
  for (const tool of missing) {
    const mine = outcomes.filter((o) => o.toolName === tool);
    if (mine.some((o) => o.success)) return undefined;
    const needed = mine.length >= 1 && failedWithPermanentError(state, tool) ? 1 : MIN_FAILED_CALLS;
    if (mine.length < needed) return undefined;
  }
  return missing;
}

/** Deterministic honest-decline resolution when every missing required tool has only ever failed. */
export function honestDeclineOf(
  state: KernelState,
  input: KernelInput,
  outstanding: readonly string[],
  basis?: readonly RequirementBasis[],
): HonestDecline | undefined {
  const rawMissing = missingRequired(state.evidence, input.requiredTools ?? [], input.requiredToolQuantities);
  const missing = neverSucceededAmong(state, rawMissing);
  if (missing === undefined || outstanding.length === 0) return undefined;
  const text = latestTextAfterEvidence(state);
  if (text === undefined) return undefined;
  const blocks = (item: string, i: number): boolean =>
    !missing.some((tool) => item.includes(`\`${tool}\``)) && basis?.[i] !== "heuristic";
  if (outstanding.some(blocks)) return undefined;
  return looksLikeHonestDecline(text) ? { text, missing } : undefined;
}

/** True when outstanding required tools have already failed and the model's reply is an honest decline. */
export function declineSettlesOutstanding(
  state: KernelState,
  input: KernelInput,
  outstanding: readonly string[],
  text?: string,
): boolean {
  const missing = neverSucceededAmong(
    state,
    missingRequired(state.evidence, input.requiredTools ?? [], input.requiredToolQuantities),
  );
  if (missing === undefined || outstanding.length === 0) return false;
  if (!outstanding.every((item) => missing.includes(item))) return false;
  const said = text?.trim() ? text : latestTextAfterEvidence(state);
  return said !== undefined && looksLikeHonestDecline(said);
}

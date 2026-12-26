/**
 * exit-gate-answer.ts — the answer-shape reads the exit gate (`exit-gate.ts`)
 * disposes on: whether a proposed deliverable is an answer yet (`answerGap`),
 * which validated tool results arrived after a step (`evidenceAfter`), whether
 * the run gathered handoff material, and the model's current draft answer.
 *
 * Pure reads of the step record; no kernel step, gate decision or termination
 * lives here. Split out of `exit-gate.ts` (2026-12-02) to keep the gate under
 * the 1,000-LOC new-giant bar; `exit-gate.ts` re-exports the public names.
 */
import { deliverableToContent, type Deliverable } from "@reactive-agents/core";
import type { ReasoningStep } from "../../types/index.js";
import type { KernelState } from "../state/kernel-state.js";
import { deliverableTextOf } from "../capabilities/reason/assistant-turn.js";
import { unresolvedThoughtSet } from "../capabilities/reflect/unresolved-steps.js";
import { detectContinuationIntent } from "../capabilities/verify/quality-utils.js";
import { collectValidatedObservations, getDeliverableObservationContent, MIN_MODEL_SYNTHESIS_LENGTH } from "./runner-helpers/deliverable.js";

const NO_ANSWER = "write the final answer to the task (no answer has been written yet)";
const RAW_ONLY = "write the final answer from the gathered tool results (only raw tool output exists so far)";
const NEXT_STEP = "write the final answer (the last text announced a next step instead of answering)";
const CALL_NARRATION = "write the final answer (the last text was narration around a tool call, not an answer)";

/** Tool names of validated observations at step index > `after`. */
export function evidenceAfter(state: KernelState, after: number): readonly string[] {
  const names: string[] = [];
  for (let i = after + 1; i < state.steps.length; i++) {
    const step = state.steps[i]!;
    if (getDeliverableObservationContent(state, step) === null) continue;
    const name = step.metadata?.observationResult?.toolName ?? "a tool";
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** Why the proposed deliverable is not yet an answer, or undefined when it is one. */
export function answerGap(state: KernelState, d: Deliverable): string | undefined {
  if (d.source === "sentinel") return NO_ANSWER;
  const text = deliverableToContent(d).trim();
  if (text.length === 0) return NO_ANSWER;
  if (d.source === "tool_artifact" || (d.source === "harness_synthesis" && d.synthesized === undefined)) {
    return RAW_ONLY;
  }
  if (detectContinuationIntent(text).isContinuation) return NEXT_STEP;
  if (d.source !== "model_synthesis") return undefined;
  let at = -1;
  for (let i = state.steps.length - 1; i >= 0; i--) {
    const s = state.steps[i]!;
    if (s.type === "thought" && deliverableTextOf(s).trim() === text) {
      at = i;
      break;
    }
  }
  if (at < 0) return undefined; // committed by an earlier path; cannot place it in the record
  if ((state.steps[at]!.metadata?.assistantTurn?.callIds.length ?? 0) > 0) return CALL_NARRATION;
  const later = evidenceAfter(state, at);
  return later.length > 0
    ? `write the final answer using the results from ${later.join(", ")} (they arrived after the current answer text was written)`
    : undefined;
}

function draftTextOf(step: ReasoningStep, shaped: ReadonlySet<ReasoningStep>): string | undefined {
  if (step.type !== "thought" || shaped.has(step)) return undefined;
  const text = deliverableTextOf(step).trim();
  return text.length >= MIN_MODEL_SYNTHESIS_LENGTH && !detectContinuationIntent(text).isContinuation
    ? text
    : undefined;
}

/**
 * Material the run gathered: validated tool evidence, or a model-authored
 * draft substantial enough to be an answer candidate (the same
 * {@link MIN_MODEL_SYNTHESIS_LENGTH} bar deliverable assembly uses) that is
 * not a promise to act. Gates `handoff` only — the deny-once nudge does not
 * need material (it asks the model to write the answer it has not written).
 */
export function hasHandoffMaterial(state: KernelState): boolean {
  if (state.steps.some((s) => getDeliverableObservationContent(state, s) !== null)) return true;
  const shaped = unresolvedThoughtSet(state.steps); // shaped replies are never drafts
  return state.steps.some((s) => draftTextOf(s, shaped) !== undefined);
}

/**
 * The model's current draft answer: the most recent draft thought that did not
 * also call a tool (narration around a call is not an answer). Undefined when
 * the model never wrote one, or when validated tool results arrived after it
 * (the stale-text shape {@link answerGap} names): a draft written before the
 * evidence it should use is never shipped (exact-value run2 shape).
 */
export function latestModelDraft(state: KernelState): string | undefined {
  const shaped = unresolvedThoughtSet(state.steps);
  for (let i = state.steps.length - 1; i >= 0; i--) {
    const step = state.steps[i]!;
    if ((step.metadata?.assistantTurn?.callIds.length ?? 0) > 0) continue;
    const text = draftTextOf(step, shaped);
    if (text !== undefined) return evidenceAfter(state, i).length === 0 ? text : undefined;
  }
  return undefined;
}

const SALVAGE_MAX_OBSERVATIONS = 8;
const SALVAGE_MAX_CHARS = 4000;
const SALVAGE_PER_OBS_CHARS = 800;

/**
 * Grounded partial summary assembled deterministically from validated tool
 * observations when a run stops via `stall_deliverable` or exhausted
 * `thinking-runaway` without a model-authored final draft.
 */
export function salvagedEvidenceSummary(state: KernelState): string | undefined {
  const observations = collectValidatedObservations(state);
  if (observations.length === 0) return undefined;
  const recent = observations.slice(-SALVAGE_MAX_OBSERVATIONS);
  const lines: string[] = [
    `Partial findings salvaged from ${observations.length} successful tool call(s):`,
  ];
  let budget = SALVAGE_MAX_CHARS - lines[0]!.length;
  for (const obs of recent) {
    const trimmed = obs.content.trim();
    if (trimmed.length === 0) continue;
    const snippet = trimmed.length > SALVAGE_PER_OBS_CHARS
      ? `${trimmed.slice(0, SALVAGE_PER_OBS_CHARS)}…`
      : trimmed;
    const entry = `\n\n[${obs.toolName}]\n${snippet}`;
    if (entry.length > budget && lines.length > 1) break;
    lines.push(entry);
    budget -= entry.length;
  }
  return lines.length > 1 ? lines.join("") : undefined;
}

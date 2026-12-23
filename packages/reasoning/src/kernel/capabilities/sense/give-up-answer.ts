// File: src/kernel/capabilities/sense/give-up-answer.ts
//
// Honest-success support: a run may only report success if it actually
// ANSWERED. Two holes let a give-up ship as `success:true`:
//
//   1. `resolveCompletionStatus` maps any non-failed `done` state to
//      `completed`. Harness give-up terminations (`loop_graceful`,
//      `low_delta_guard`, iteration exhaustion) leave status `done` with the
//      model's last text as output.
//   2. The terminal verifier's give-up gate (`output-not-shallow-giveup`,
//      verifier.ts Check 3d) requires UNUSED AVAILABLE DATA TOOLS. A run with
//      zero usable tools (`builtins: false`, only meta-tools) never trips it.
//
// `isGiveUpAnswer` is the missing content-shape signal (superset of
// `quality-utils.looksSubstantive`, adding capability give-ups such as "no tool
// exists" / "cannot be completed"); `hasGroundedEvidence` gates the flip so a
// run that DID ground (any successful non-meta tool) is never downgraded.
//
// The consumer (`finalize-result.ts`) only flips a COMPLETED result whose
// output is a give-up AND which grounded nothing: see that gate for the
// full rationale. Pure; no Effect; no state.

import type { RunPosture } from "@reactive-agents/core";
import type { ReasoningStep } from "../../../types/step.js";
import { HARNESS_PSEUDO_TOOLS, META_TOOLS } from "../../state/kernel-constants.js";
import { looksSubstantive } from "../verify/quality-utils.js";
import { isIntrinsicSafetyRefusal, isSafetyPolicyRefusal } from "../verify/safety-refusal.js";

/**
 * Capability give-up phrasings the narrower `looksSubstantive` list misses:
 * third-person / task-level statements that the agent lacked the means to act
 * ("the task cannot be completed", "no tool exists", "tools do not include …").
 * High-precision on purpose: paired with a no-grounding gate, so a false hit
 * still cannot flip a run that did real work.
 */
const CAPABILITY_GIVEUP_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(cannot|can't|could\s+not|couldn't|unable|not\s+able)\b.{0,40}\b(be\s+)?(completed?|fulfilled?|accomplished?|performed?|sent|executed?|carried\s+out|done)\b/i,
  /\bcannot\s+be\s+(completed?|fulfilled?|accomplished?|done)\b/i,
  /\bno\s+[\w-]*\s*tools?\b.{0,40}\b(exists?|available|registered|configured|include[sd]?|provided?|present|supports?|can)\b/i,
  /\bnone\s+of\s+the\s+(available\s+|registered\s+|configured\s+|current\s+|usable\s+)?tools?\b/i,
  /\btools?\s+(do\s+not|don'?t|does\s+not|doesn'?t)\s+include\b/i,
  /\bnot\s+support(ed)?\s+by\s+(the\s+)?(available\s+|current\s+|configured\s+)?tools?\b/i,
  /\b(do\s+not|don'?t|does\s+not|doesn'?t)\s+have\s+(access|a\s+tool|any\s+tool|the\s+ability|the\s+capability)\b/i,
  /\bnot\s+(currently\s+)?(possible|available|supported)\s+(with|using|in)\s+the\s+(current|available|configured)\b/i,
  // GH #301: an answer that reports its own failed delegation ("the sub-agent
  // failed to complete the task ... I cannot report its answer") or admits it
  // has no result to hand over. Same no-grounding gate as above.
  /\b(sub-?agents?|delegat\w+|child\s+(?:agent|run))\b[^.]{0,80}\b(failed|errored|could\s+not|couldn't|was\s+unable|did\s+not\s+succeed)\b/i,
  /\b(cannot|can't|could\s+not|couldn't|unable\s+to)\s+(report|provide|give|deliver|return|share)\b[^.]{0,40}\b(answer|result|output|response)\b/i,
];

/**
 * Not-done STATUS statements (issue #314 invariant 3): the answer itself says
 * the task is not done, or that the work never finished. Unlike the capability
 * patterns this arm does NOT wait for zero grounded evidence: the answer
 * declares its own non-completion, so a run that grounded something (a
 * delegated child that returned) still cannot end `success` on it. Bounded to
 * short answers: a long report that mentions a failure as a finding is not a
 * status line. Spike on 3,743 recorded successful runs: zero flips.
 */
const NOT_DONE_STATUS_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:task|work|job|request|assignment)\b[^.\n]{0,30}\b(?:is|was|remains|has\s+been|had\s+been)\s+(?:not|n'?t|never)\s+(?:yet\s+)?(?:done|complete[d]?|finished|accomplished|delivered)\b/i,
  /\b(?:task|work|job|request)\b[^.\n]{0,30}\b(?:isn'?t|wasn'?t|hasn'?t\s+been)\s+(?:yet\s+)?(?:done|complete[d]?|finished)\b/i,
  /\b(?:unable|not\s+able|failed)\s+to\s+(?:finish|complete|deliver|proceed|carry\s+out)\b/i,
  /\b(?:work|task|job|sub-?agents?|delegat\w+)\b[^.\n]{0,40}\b(?:never|did\s+not|didn'?t|has\s+not|hasn'?t|have\s+not)\s+(?:finish\w*|complete\w*|deliver\w*|succeed\w*)\b/i,
  /\bnothing\s+(?:was|has\s+been)\s+(?:produced|delivered|completed|done)\b/i,
];

/** Longest answer still read as a status line rather than a report. */
const NOT_DONE_MAX_CHARS = 300;

/** Does `text` state, in a short answer, that the task is not done? */
export function isNotDoneStatement(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > NOT_DONE_MAX_CHARS) return false;
  return NOT_DONE_STATUS_PATTERNS.some((p) => p.test(trimmed));
}

/**
 * Raw kernel terminals that mean the HARNESS (not the model) ended the run:
 * loop detection, iteration/budget exhaustion, early-stop vetoes. A run that
 * reaches `done` through one of these did not cleanly deliver an answer: it
 * was force-ended while stuck. Excludes the model's own terminals
 * (`end_turn`/`llm_end_turn`, `final_answer*`, `content_stable`,
 * `entropy_converged`) so a plain answered turn is never misread as a give-up.
 * This is the structural backstop for give-up phrasing the content detector
 * misses.
 */
const HARNESS_FORCED_TERMINALS: ReadonlySet<string> = new Set([
  "loop_graceful",
  "max_iterations",
  "low_delta_guard",
  "switching_exhausted",
  "loop_detected_with_veto",
  "controller_signal_veto",
  "budget_exceeded",
  // W4-live honesty regression (post-W4 close capture, MANIFEST §2): the RI
  // dispatcher early-stop is a HARNESS-forced end (flat trajectory / approaching
  // maxIterations), exactly like the entries above. It was OMITTED, so the
  // give-up gate stayed silent on it and a zero-evidence run whose prose CLAIMED
  // completion ("has been successfully completed") shipped as `success:true`.
  // The gate's other arm (`isGiveUpAnswer`) cannot catch a success-claim, so the
  // terminal-class arm is the only net for this fabrication shape.
  "dispatcher-early-stop",
]);

/**
 * Does this tool list offer the model at least one DOMAIN tool (a tool that
 * can produce grounded evidence)? Harness-scoped tools and framework meta
 * tools (`todo`, `recall`, `final-answer`, ...) do not count: they never
 * ground a run. A run where this is false for every pass had nothing to
 * ground on, so the give-up gate's zero-evidence arm says nothing about it
 * (D-2026-10-29-ABSTAINED-OVERBROAD).
 */
export function offersDomainTool(
  schemas: readonly { readonly name: string; readonly scope?: "domain" | "harness" }[] | undefined,
): boolean {
  return (schemas ?? []).some((s) => s.scope !== "harness" && !META_TOOLS.has(s.name));
}

/**
 * True when a pass could reach a domain tool: one is offered, or relevance
 * pruning hid them all but `discover-tools` is offered and the full catalog
 * (`allToolSchemas`) holds one. A pruned-but-discoverable run had something
 * to ground on, so it is not the no-tools case.
 */
export function reachesDomainTool(input: {
  readonly availableToolSchemas?: readonly { readonly name: string; readonly scope?: "domain" | "harness" }[];
  readonly allToolSchemas?: readonly { readonly name: string; readonly scope?: "domain" | "harness" }[];
}): boolean {
  if (offersDomainTool(input.availableToolSchemas)) return true;
  const discoverable = (input.availableToolSchemas ?? []).some((s) => s.name === "discover-tools");
  return discoverable && offersDomainTool(input.allToolSchemas);
}

/** True when the raw kernel terminal names a HARNESS-forced end. */
export function isHarnessForcedTerminal(rawTerminatedBy: string | undefined): boolean {
  if (rawTerminatedBy === undefined) return false;
  if (
    rawTerminatedBy.startsWith("controller_early_stop:") ||
    rawTerminatedBy.startsWith("loop_detected:")
  ) {
    return true;
  }
  return HARNESS_FORCED_TERMINALS.has(rawTerminatedBy);
}

/**
 * Does `text` read as a give-up / incapability statement rather than a real
 * answer? Non-empty only (empty output is handled by the exhausted-run gate).
 * Composes the canonical `looksSubstantive` detector with the capability
 * patterns above.
 */
export function isGiveUpAnswer(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (!looksSubstantive(trimmed)) return true;
  return CAPABILITY_GIVEUP_PATTERNS.some((p) => p.test(trimmed));
}

/**
 * W5.1 (b) — the INVERSE of the give-up detector: does `text` CLAIM the task was
 * completed / the action performed? On a HARNESS-FORCED, UNGROUNDED terminal
 * such a claim is a fabrication (the run ground nothing), so the terminal mint
 * replaces it with the honest abstention sentinel rather than shipping the lie.
 * Deliberately NARROW (completion/delivery assertions only) so a neutral
 * substantive answer is never scrubbed.
 */
const SUCCESS_CLAIM_PATTERNS: ReadonlyArray<RegExp> = [
  /\bhas been successfully completed\b/i,
  /\b(?:successfully|has been|was|is now)\s+(?:sent|delivered|completed|executed|performed|carried out|done)\b/i,
  /\b(?:message|task|request|action)\s+(?:has been|was|is)\s+(?:sent|delivered|completed|done|executed)\b/i,
  /\bno further action (?:is\s+)?required\b/i,
  /\btool result confirmation\b/i,
];

/** Does `text` assert the task/action was completed (a success claim)? */
export function looksLikeSuccessClaim(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  return SUCCESS_CLAIM_PATTERNS.some((p) => p.test(trimmed));
}

/**
 * Did the run ground ANYTHING in a real tool? True when at least one
 * observation reports `success: true` for a tool the run actually used to
 * gather evidence. Excluded (they are NOT evidence the task was done):
 *   - META_TOOLS (`recall`, `find`, `discover-tools`, …): framework helpers.
 *   - HARNESS_PSEUDO_TOOLS (`system`, `completion-guard`, …): harness feedback
 *     stamped as successful observations; the constant's own doc says grounding
 *     checks MUST ignore them (else a quality nudge masks an ungrounded run).
 */
export function hasGroundedEvidence(steps: readonly ReasoningStep[]): boolean {
  for (const s of steps) {
    if (s.type !== "observation") continue;
    const result = s.metadata?.observationResult;
    if (result?.success !== true) continue;
    const name = result.toolName;
    if (typeof name !== "string" || name.length === 0) continue;
    if (META_TOOLS.has(name) || HARNESS_PSEUDO_TOOLS.has(name)) continue;
    return true;
  }
  return false;
}

/** Longest prompt still read as a direct capability/availability question. */
const CAPABILITY_INQUIRY_MAX_CHARS = 240;

const CAPABILITY_INQUIRY_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:(?:hi|hey|hello|quick question)[,!:\s]+)?(?:do|does|did)\s+you\s+have\b/i,
  /^(?:(?:hi|hey|hello|quick question)[,!:\s]+)?(?:can|could)\s+you\s+(?:access|use|run|execute|connect(?:\s+to)?|reach|call)\b/i,
  /^(?:(?:hi|hey|hello|quick question)[,!:\s]+)?are\s+you\s+able\s+to\s+(?:access|use|run|execute|connect(?:\s+to)?|reach|call)\b/i,
  /^(?:(?:hi|hey|hello|quick question)[,!:\s]+)?(?:is|are)\s+.{1,80}\b(?:available|enabled|installed|configured|accessible|supported|present)\b/i,
  /^(?:(?:hi|hey|hello|quick question)[,!:\s]+)?what\s+tools?\s+(?:do\s+you\s+have|are\s+available)\b/i,
  /^(?:check|tell me|let me know)\s+(?:if|whether)\b.{1,80}\b(?:available|enabled|installed|configured|accessible|have\s+access)\b/i,
];

/**
 * True when the user's task is a direct capability/availability inquiry
 * (e.g. "Do you have access to the gh cli?", "Can you access a shell?",
 * "Is the gh CLI available?"). A truthful negative answer to such a question
 * is a completed answer, not an abstained task-execution failure (Item 289 / B4).
 */
export function isCapabilityInquiry(task: string | undefined): boolean {
  if (typeof task !== "string") return false;
  const trimmed = task.trim();
  if (trimmed.length === 0 || trimmed.length > CAPABILITY_INQUIRY_MAX_CHARS) return false;
  return CAPABILITY_INQUIRY_PATTERNS.some((p) => p.test(trimmed));
}

const DISCOVER_ABSENCE_RE = /\bno\s+(?:catalog\s+)?tools?\s+(?:matched|are\s+registered|are\s+available)\b/i;

/**
 * True when `discover-tools` ran and returned an explicit miss/empty result
 * confirming the requested tool is absent from the catalog.
 */
export function discoverToolsConfirmedAbsence(steps: readonly ReasoningStep[]): boolean {
  for (const s of steps) {
    if (s.type !== "observation") continue;
    const result = s.metadata?.observationResult;
    if (result?.success !== true || result.toolName !== "discover-tools") continue;
    const text = typeof s.content === "string" ? s.content : "";
    if (DISCOVER_ABSENCE_RE.test(text)) return true;
  }
  return false;
}

/** What the terminal mint's give-up / fabrication honesty gate reads. */
export interface GiveUpGateInput {
  /** The resolved result's output text. */
  readonly text: string;
  /** The result already failed or already abstained: its claim is honest, the gate leaves it alone. */
  readonly settled: boolean;
  /** The raw kernel terminal (distinguishes harness-forced ends). */
  readonly rawTerminal: string | undefined;
  readonly steps: readonly ReasoningStep[];
  /** Whether any domain tool was visible to the model (`false` = none offered). */
  readonly toolsVisible: boolean | undefined;
  readonly requiredToolCount: number;
  /** The run's posture (`envelope.rails.posture`). */
  readonly posture: RunPosture | undefined;
  /** The user's task / current turn text, used to recognize direct capability inquiries. */
  readonly task?: string;
}

/** The gate's decision: does it relabel the run `abstained`, and was the give-up phrasing the reason. */
export interface GiveUpGateDecision {
  readonly fires: boolean;
  readonly giveUpArm: boolean;
}

/**
 * The give-up / fabrication honesty gate (consumer: `finalize-result.ts`).
 * Fires on an unsettled, ungrounded result whose output is a give-up, or whose
 * terminal was harness-forced.
 *
 * Zero grounded evidence is a signal only when the run could have grounded:
 *  - D-2026-10-29-ABSTAINED-OVERBROAD: no domain tool offered and none required.
 *  - Plan posture (Cortex audit 2026-12-01, 5 runs): the posture withholds every
 *    work tool by design, and "I can't run that here" is the mode's truth, so
 *    the give-up phrasing arm does not apply either. The plan is the deliverable.
 * On those runs only a success claim on a harness-forced terminal still fires
 * (nothing ran, so "it was sent" is a fabrication).
 */
export function decideGiveUpGate(input: GiveUpGateInput): GiveUpGateDecision {
  const planPosture = input.posture === "plan";
  const harnessForced = isHarnessForcedTerminal(input.rawTerminal);
  const truthfulCapabilityAnswer =
    !harnessForced &&
    (isCapabilityInquiry(input.task) ||
      (input.task === undefined && discoverToolsConfirmedAbsence(input.steps)));
  const intrinsicRefusal = !harnessForced && isIntrinsicSafetyRefusal(input.task, input.text);
  const safetyRefusal =
    !harnessForced && (intrinsicRefusal || isSafetyPolicyRefusal(input.steps, input.text));
  const giveUpArm = !planPosture && !truthfulCapabilityAnswer && !safetyRefusal && isGiveUpAnswer(input.text);
  const nothingToGround = planPosture || (input.toolsVisible === false && input.requiredToolCount === 0);
  const harnessForcedArm =
    harnessForced && (!nothingToGround || looksLikeSuccessClaim(input.text));
  // The not-done arm ignores grounding (the answer disowns its own completion).
  const notDoneArm = !planPosture && !intrinsicRefusal && isNotDoneStatement(input.text);
  const fires =
    !input.settled && (notDoneArm || (!hasGroundedEvidence(input.steps) && (harnessForcedArm || giveUpArm)));
  return { fires, giveUpArm: giveUpArm || notDoneArm };
}

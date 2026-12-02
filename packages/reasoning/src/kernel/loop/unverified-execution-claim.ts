// File: src/kernel/loop/unverified-execution-claim.ts
//
// The exit gate's rule for an answer that claims an execution outcome no run
// observation backs ("all tests pass" when an executor tool was on the surface
// or attempted and none succeeded; claimed-actions.ts, rw-7 2026-12-02).
// Owner decision 2026-12-02: "Correct once, then partial."
//
//   1. First fire, with an iteration left: ONE correction turn, for every exit
//      kind. The gate denies the exit (`deny` for the model's answer,
//      `deny-once` for a soft guard) and names the claim: run the check to back
//      it, or remove it and say it was not verified. The record's reason
//      carries {@link CLAIM_CORRECTION_REASON}, so the turn is given once per run.
//   2. The claim still in the next answer, or no iteration left: when nothing
//      else is outstanding the run ships as a `partial` with
//      `Unfinished: unverified claim: <claim>`, whatever the answer's length (the
//      gate's draft-length bar does not apply to this cause), never `failed`.
//      Other outstanding work keeps its own disposition.
//   3. Another exit (a guard's, the cap) after the correction turn and before
//      the model answered it: the claim still stands, though the exit's own
//      deliverable may not carry it (cogito:8b rw-7: the dispatcher early stop
//      fired on the correction turn's own iteration; 2026-12-02 H3
//      claim-correction report, finding 1). The correction record's claim
//      items join that exit's outstanding list ({@link standingClaimItems}) and
//      the gate's own disposition applies: a handoff names the claim in its
//      `Unfinished:` list and never ships as success.
//   The correction turn is one denial: the model-answer bound
//   (model-answer-bound.ts) counts it, and step 2 ships without waiting for
//   that bound, so this cause costs at most one extra model call.
//
// Each step records a `guard-fired` event, guard `unverified_execution_claim`,
// cause `claimed-execution-unobserved`, `metadata.resolution`:
//   correction-turn (outcome block), shipped-partial (terminate),
//   preempted (terminate: another exit ended the run while the claim stood,
//   before the model answered the correction turn),
//   corrected (pass: a model answer after the correction turn no longer
//   carries the claim, `how: removed`, or a successful executor call backs it,
//   `how: backed`).
//
// Switch: `disabledGuards: ["unverified_execution_claim"]` (measurement only)
// turns the rule off: no claim item, no event, no verifier rejection.
//
// Pure reads plus events; the gate applies the decision.

import { Effect } from "effect";
import type { KernelInput, KernelState } from "../state/kernel-state.js";
import type { ReasoningStep } from "../../types/index.js";
import type { ExitGateDecision, ExitProposer } from "./exit-gate.js";
import {
  UNVERIFIED_CLAIM_PREFIX,
  attemptedToolNames,
  isExecutorTool,
  succeededToolNames,
  unbackedClaimedActions,
  type UnbackedClaim,
} from "../capabilities/verify/claimed-actions.js";
import { resolveFabricationGuardMode } from "../capabilities/verify/evidence-grounding.js";
import { guardDisabled } from "../../harness-config.js";
import { emitGuardFired } from "../utils/diagnostics.js";

/** Trace `guard` name of the event (activity key `guard:unverified_execution_claim:<outcome>`). */
export const UNVERIFIED_EXECUTION_CLAIM_GUARD = "unverified_execution_claim";

/** Reason prefix on the gate record of the correction turn (`<prefix>:<proposal reason>`). */
export const CLAIM_CORRECTION_REASON = "unverified_execution_claim";

const CAUSE = "claimed-execution-unobserved";

/** The answer's execution-outcome claims no successful executor call backs (empty when the fabrication guard is off). */
export function unverifiedExecutionClaims(
  state: KernelState,
  input: KernelInput,
  output: string,
): readonly UnbackedClaim[] {
  if (resolveFabricationGuardMode(input.fabricationGuard) === "off" || guardDisabled(input.harness, UNVERIFIED_EXECUTION_CLAIM_GUARD)) return [];
  const surface = (input.availableToolSchemas ?? []).map((t) => t.name);
  return unbackedClaimedActions(output, surface, succeededToolNames(state.steps), attemptedToolNames(state.steps)).filter(
    (c) => c.kind === "execution-outcome",
  );
}

const isCorrection = (s: ReasoningStep): boolean =>
  s.metadata?.exitGate?.reason.startsWith(`${CLAIM_CORRECTION_REASON}:`) === true;

/** True once the run's one correction turn was given. */
export const correctionGiven = (steps: readonly ReasoningStep[]): boolean => steps.some(isCorrection);

/** An outstanding item that is an execution-outcome claim (claimed-actions.ts `describeUnbackedClaim`). */
export const isClaimItem = (item: string): boolean => item.startsWith(UNVERIFIED_CLAIM_PREFIX);

/** The `Unfinished:` line of a claim item: `unverified claim: "<claim>"`, without the guidance. */
export const unfinishedClaimLine = (item: string): string =>
  isClaimItem(item) ? item.slice(0, item.indexOf('". ') + 1 || item.length) : item;

/** A model answer: a thought with text that called no tool (narration around a call is not one). */
const isModelAnswer = (s: ReasoningStep): boolean =>
  s.type === "thought" && (s.metadata?.assistantTurn?.callIds.length ?? 0) === 0 && s.content.trim().length > 0;

/** Index of the correction turn's gate record in `history`, or -1. */
function correctionAt(history: readonly ReasoningStep[]): number {
  for (let i = history.length - 1; i >= 0; i--) if (isCorrection(history[i]!)) return i;
  return -1;
}

const backedByExecutor = (steps: readonly ReasoningStep[]): boolean => [...succeededToolNames(steps)].some(isExecutorTool);

/**
 * The claim items still standing at a non-model exit (file header, step 3):
 * the correction turn's claim items, when the exit's own outstanding list
 * (`judged`) names no claim, the model has not answered since the correction
 * turn, and no executor call has succeeded. Empty otherwise, and always for
 * the model's own exit (its answer is what the gate judges).
 */
export function standingClaimItems(args: {
  readonly history: readonly ReasoningStep[];
  readonly input: KernelInput;
  readonly proposedBy: ExitProposer;
  readonly judged: readonly string[];
}): readonly string[] {
  const { history } = args;
  if (args.proposedBy === "model" || args.judged.some(isClaimItem) || guardDisabled(args.input.harness, UNVERIFIED_EXECUTION_CLAIM_GUARD)) return [];
  const at = correctionAt(history);
  if (at < 0 || history.slice(at + 1).some(isModelAnswer) || backedByExecutor(history)) return [];
  return (history[at]!.metadata?.exitGate?.outstanding ?? []).filter(isClaimItem);
}

/**
 * What the gate does about the claim:
 *   none          no claim: the gate's own disposition stands;
 *   correct       the one correction turn (deny, naming the claim);
 *   ship-partial  nothing else outstanding: ship the answer as a partial now;
 *   defer         other work is outstanding: the gate's own disposition stands;
 *   preempted     another exit came before the model answered the correction
 *                 turn ({@link standingClaimItems}): the gate's own disposition
 *                 stands, with the claim on its outstanding list.
 */
export type ClaimDisposition = "none" | "correct" | "ship-partial" | "defer" | "preempted";

/**
 * The claim rule (see the file header). `roomForOneMore`: one more think call
 * fits under the cap. `standing`: the exit's outstanding list carries
 * {@link standingClaimItems}.
 */
export function disposeClaim(args: {
  readonly outstanding: readonly string[];
  readonly history: readonly ReasoningStep[];
  readonly kind: "soft" | "cap";
  readonly roomForOneMore: boolean;
  readonly standing?: boolean;
}): ClaimDisposition {
  if (!args.outstanding.some(isClaimItem)) return "none";
  if (args.standing === true) return "preempted";
  if (!correctionGiven(args.history) && args.kind === "soft" && args.roomForOneMore) return "correct";
  return args.outstanding.every(isClaimItem) ? "ship-partial" : "defer";
}

/**
 * True while the correction turn awaits its resolution: it was given, and every
 * gate record after it is a non-model exit the gate denied (the model has yet
 * to answer at an exit).
 */
function correctionPending(history: readonly ReasoningStep[]): boolean {
  const at = correctionAt(history);
  return (
    at >= 0 &&
    history.slice(at + 1).every((s) => {
      const g = s.metadata?.exitGate;
      return g === undefined || (g.proposedBy !== "model" && (g.gateDecision === "deny" || g.gateDecision === "deny-once"));
    })
  );
}

/** The claim of a claim item: `unverified claim: "<claim>". ...` → `<claim>`. */
const claimOfItem = (item: string): string => unfinishedClaimLine(item).slice(UNVERIFIED_CLAIM_PREFIX.length + 1, -1);

/**
 * The claim's `guard-fired` event for this exit, or nothing: `correct` →
 * correction-turn (block), `ship-partial` → shipped-partial (terminate). While
 * the correction turn is pending: a successful executor call → corrected,
 * backed (pass); a model answer without the claim → corrected, removed (pass);
 * the run ending with the claim on its outstanding list among other work →
 * preempted (terminate) when the model never answered the correction turn, else
 * shipped-partial (terminate).
 */
export function emitClaimResolution(args: {
  readonly taskId: string;
  readonly state: KernelState;
  readonly input: KernelInput;
  readonly output: string;
  readonly disposition: ClaimDisposition;
  readonly history: readonly ReasoningStep[];
  readonly proposedBy: ExitProposer;
  readonly decision: ExitGateDecision;
  /** The exit's outstanding list (claim items included). */
  readonly outstanding: readonly string[];
}): Effect.Effect<void> {
  const { state, disposition, history } = args;
  const event = (outcome: "block" | "terminate" | "pass", resolution: string, extra: Record<string, unknown>) =>
    emitGuardFired({
      taskId: args.taskId,
      iteration: state.iteration,
      guard: UNVERIFIED_EXECUTION_CLAIM_GUARD,
      outcome,
      reason: `${CAUSE}: ${resolution}`,
      metadata: { cause: CAUSE, resolution, ...extra },
    });
  if (disposition === "correct" || disposition === "ship-partial") {
    const claims = unverifiedExecutionClaims(state, args.input, args.output);
    const detail = { claims: claims.map((c) => c.phrase), executors: [...new Set(claims.flatMap((c) => c.tools))] };
    return disposition === "correct" ? event("block", "correction-turn", detail) : event("terminate", "shipped-partial", detail);
  }
  if (!correctionPending(history) || guardDisabled(args.input.harness, UNVERIFIED_EXECUTION_CLAIM_GUARD)) return Effect.void;
  const answered = args.proposedBy === "model" || history.slice(correctionAt(history) + 1).some(isModelAnswer);
  if (disposition === "preempted" || disposition === "defer") {
    // The run ends with the claim on its list: never "corrected". Denied: the model still gets its turn.
    if (args.decision !== "accept" && args.decision !== "handoff") return Effect.void;
    const claims = args.outstanding.filter(isClaimItem).map(claimOfItem);
    return event("terminate", answered ? "shipped-partial" : "preempted", { claims, endedBy: args.proposedBy });
  }
  if (disposition !== "none") return Effect.void;
  if (backedByExecutor(state.steps)) return event("pass", "corrected", { how: "backed" });
  return answered ? event("pass", "corrected", { how: "removed" }) : Effect.void;
}

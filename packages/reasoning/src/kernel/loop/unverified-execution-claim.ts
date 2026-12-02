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
//   The correction turn is one denial: the model-answer bound
//   (model-answer-bound.ts) counts it, and step 2 ships without waiting for
//   that bound, so this cause costs at most one extra model call.
//
// Each step records a `guard-fired` event, guard `unverified_execution_claim`,
// cause `claimed-execution-unobserved`, `metadata.resolution`:
//   correction-turn (outcome block), shipped-partial (terminate),
//   corrected (pass: the next exit's answer removed or backed the claim).
//
// Pure reads plus events; the gate applies the decision.

import { Effect } from "effect";
import type { KernelInput, KernelState } from "../state/kernel-state.js";
import type { ReasoningStep } from "../../types/index.js";
import {
  UNVERIFIED_CLAIM_PREFIX,
  attemptedToolNames,
  isExecutorTool,
  succeededToolNames,
  unbackedClaimedActions,
  type UnbackedClaim,
} from "../capabilities/verify/claimed-actions.js";
import { resolveFabricationGuardMode } from "../capabilities/verify/evidence-grounding.js";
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
  if (resolveFabricationGuardMode(input.fabricationGuard) === "off") return [];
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

/**
 * What the gate does about the claim:
 *   none          no claim: the gate's own disposition stands;
 *   correct       the one correction turn (deny, naming the claim);
 *   ship-partial  nothing else outstanding: ship the answer as a partial now;
 *   defer         other work is outstanding: the gate's own disposition stands.
 */
export type ClaimDisposition = "none" | "correct" | "ship-partial" | "defer";

/** The claim rule (see the file header). `roomForOneMore`: one more think call fits under the cap. */
export function disposeClaim(args: {
  readonly outstanding: readonly string[];
  readonly history: readonly ReasoningStep[];
  readonly kind: "soft" | "cap";
  readonly roomForOneMore: boolean;
}): ClaimDisposition {
  if (!args.outstanding.some(isClaimItem)) return "none";
  if (!correctionGiven(args.history) && args.kind === "soft" && args.roomForOneMore) return "correct";
  return args.outstanding.every(isClaimItem) ? "ship-partial" : "defer";
}

/**
 * The claim's `guard-fired` event for this exit, or nothing: `correct` →
 * correction-turn (block), `ship-partial` → shipped-partial (terminate), and
 * the first exit after the correction turn with no claim left → corrected (pass).
 */
export function emitClaimResolution(args: {
  readonly taskId: string;
  readonly state: KernelState;
  readonly input: KernelInput;
  readonly output: string;
  readonly disposition: ClaimDisposition;
  readonly history: readonly ReasoningStep[];
}): Effect.Effect<void> {
  const { state, disposition } = args;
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
  // Corrected: the latest gate record is the correction turn and this answer no longer claims.
  let last: ReasoningStep | undefined;
  for (let i = args.history.length - 1; i >= 0 && last === undefined; i--) {
    if (args.history[i]!.metadata?.exitGate !== undefined) last = args.history[i];
  }
  if (disposition !== "none" || last === undefined || !isCorrection(last)) return Effect.void;
  const backed = [...succeededToolNames(state.steps)].some(isExecutorTool);
  return event("pass", "corrected", { how: backed ? "backed" : "removed" });
}

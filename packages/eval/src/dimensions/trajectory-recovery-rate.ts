import { Effect } from "effect";
import type { DimensionScore } from "../types/eval-result.js";
import type {
  EvalLedgerEntry,
  EvalRunLedger,
  TrajectoryRecoveryProjection,
} from "../types/ledger-projection.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function hasLaterExecutedSuccess(
  ledger: EvalRunLedger,
  afterIndex: number,
  toolName?: string,
): boolean {
  for (let i = afterIndex + 1; i < ledger.length; i++) {
    const e = ledger[i];
    if (
      e !== undefined &&
      e.kind === "tool-result" &&
      e.harnessAuthored !== true &&
      e.refused !== true &&
      e.success === true &&
      (toolName === undefined || e.toolName === toolName)
    ) {
      return true;
    }
  }
  return false;
}

function hasLaterVerifiedVerdict(
  ledger: EvalRunLedger,
  afterIndex: number,
  terminalOnly: boolean,
): boolean {
  for (let i = afterIndex + 1; i < ledger.length; i++) {
    const e = ledger[i];
    if (
      e !== undefined &&
      e.kind === "verdict" &&
      e.verified === true &&
      (!terminalOnly || e.gate === "terminal")
    ) {
      return true;
    }
  }
  return false;
}

function hasLaterArtifactOrSatisfaction(
  ledger: EvalRunLedger,
  afterIndex: number,
): boolean {
  for (let i = afterIndex + 1; i < ledger.length; i++) {
    const e = ledger[i];
    if (e === undefined) continue;
    if (e.kind === "artifact") return true;
    if (e.kind === "requirement" && e.status === "satisfied") return true;
  }
  return false;
}

function hasLaterRequirementSatisfied(
  ledger: EvalRunLedger,
  afterIndex: number,
  requirementId: string,
): boolean {
  for (let i = afterIndex + 1; i < ledger.length; i++) {
    const e = ledger[i];
    if (
      e !== undefined &&
      e.kind === "requirement" &&
      e.requirementId === requirementId &&
      e.status === "satisfied"
    ) {
      return true;
    }
  }
  return false;
}

function isDisruptionRecovered(
  ledger: EvalRunLedger,
  index: number,
  entry: EvalLedgerEntry,
): boolean {
  switch (entry.kind) {
    case "tool-result": {
      if (entry.harnessAuthored === true || entry.refused === true) {
        return (
          hasLaterExecutedSuccess(ledger, index) ||
          hasLaterVerifiedVerdict(ledger, index, false)
        );
      }
      // Failed executed tool: recovered by same-tool success, or by alternate progress + verified exit
      if (entry.toolName !== undefined && hasLaterExecutedSuccess(ledger, index, entry.toolName)) {
        return true;
      }
      return (
        hasLaterVerifiedVerdict(ledger, index, true) &&
        (hasLaterExecutedSuccess(ledger, index) || hasLaterArtifactOrSatisfaction(ledger, index))
      );
    }
    case "verdict":
      return hasLaterVerifiedVerdict(ledger, index, false);
    case "requirement":
      return hasLaterRequirementSatisfied(ledger, index, entry.requirementId);
    case "handoff":
      return (
        hasLaterExecutedSuccess(ledger, index) ||
        hasLaterVerifiedVerdict(ledger, index, true)
      );
    default:
      return false;
  }
}

// ─── Pure Projection ──────────────────────────────────────────────────────────

/**
 * Project the Trajectory Recovery Rate dimension purely from a RunLedger.
 *
 * Identifies mid-run trajectory disruptions — failed executed tool calls,
 * rejected verification verdicts, blocked contract requirements, strategy
 * handoffs, and refused/guard-blocked turns — and measures what fraction are
 * followed by concrete recovery evidence later in the ledger.
 *
 * Edge cases:
 * - Empty ledger or zero disruptions → score `1.0`, `hasData: false`.
 *
 * @param ledger - Append-only RunLedger entries from an agent execution
 * @returns Normalized DimensionScore in [0, 1] with full disruption breakdown
 */
export function projectTrajectoryRecoveryRate(
  ledger: EvalRunLedger,
): TrajectoryRecoveryProjection {
  let toolFailures = 0;
  let rejectedVerdicts = 0;
  let blockedRequirements = 0;
  let handoffs = 0;
  let refusedOrGuardEvents = 0;
  let disruptions = 0;
  let recovered = 0;

  for (let i = 0; i < ledger.length; i++) {
    const entry = ledger[i];
    if (entry === undefined) continue;

    let isDisruption = false;
    if (entry.kind === "tool-result") {
      if (entry.harnessAuthored === true || entry.refused === true) {
        refusedOrGuardEvents += 1;
        isDisruption = true;
      } else if (!entry.success) {
        toolFailures += 1;
        isDisruption = true;
      }
    } else if (entry.kind === "verdict" && !entry.verified) {
      rejectedVerdicts += 1;
      isDisruption = true;
    } else if (entry.kind === "requirement" && entry.status === "blocked") {
      blockedRequirements += 1;
      isDisruption = true;
    } else if (entry.kind === "handoff") {
      handoffs += 1;
      isDisruption = true;
    }

    if (isDisruption) {
      disruptions += 1;
      if (isDisruptionRecovered(ledger, i, entry)) {
        recovered += 1;
      }
    }
  }

  const unrecovered = disruptions - recovered;
  const hasData = disruptions > 0;
  const score = hasData ? Math.max(0, Math.min(1, recovered / disruptions)) : 1;

  const details = hasData
    ? `Recovered ${recovered}/${disruptions} disruptions (toolFailures=${toolFailures}, rejectedVerdicts=${rejectedVerdicts}, blockedReqs=${blockedRequirements}, handoffs=${handoffs}, refused=${refusedOrGuardEvents})`
    : "No trajectory disruptions observed (0/0)";

  return {
    score: {
      dimension: "trajectory-recovery-rate",
      score,
      details,
    },
    breakdown: {
      disruptions,
      recovered,
      unrecovered,
      toolFailures,
      rejectedVerdicts,
      blockedRequirements,
      handoffs,
      refusedOrGuardEvents,
      hasData,
    },
  };
}

// ─── Effect Scorer ────────────────────────────────────────────────────────────

/**
 * Score the Trajectory Recovery Rate dimension from a RunLedger within Effect.
 *
 * @param params - RunLedger entries and optional case identifier
 * @returns Effect producing a deterministic DimensionScore in [0, 1]
 */
export const scoreTrajectoryRecoveryRate = (params: {
  readonly ledger: EvalRunLedger;
  readonly caseId?: string;
}): Effect.Effect<DimensionScore> =>
  Effect.sync(() => projectTrajectoryRecoveryRate(params.ledger).score);

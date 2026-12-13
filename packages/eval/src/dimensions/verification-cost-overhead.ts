import { Effect } from "effect";
import type { DimensionScore } from "../types/eval-result.js";
import type {
  EvalRunLedger,
  VerificationCostProjection,
} from "../types/ledger-projection.js";

// ─── Pure Projection ──────────────────────────────────────────────────────────

/**
 * Project the Verification Cost Overhead dimension purely from a RunLedger.
 *
 * Measures the fraction of ledger entries spent on verification overhead:
 * - Every entry recorded under `pass === "verification-retry"`
 * - Every rejected verdict (`verified === false`)
 * - Every non-terminal verdict (`gate === "per-step" | "in-loop"`)
 * - Any passing terminal verdict beyond the first baseline terminal check
 *
 * Entries are unioned by `seq` so an entry that is both a `verification-retry`
 * and a `verdict` is never double-counted. The returned score is
 * `1 - overheadRatio` in `[0, 1]` (higher is better — 1.0 = zero overhead).
 *
 * Edge cases:
 * - Empty ledger → `overheadRatio = 0`, `score = 1.0`, `hasData = false`.
 *
 * @param ledger - Append-only RunLedger entries from an agent execution
 * @returns Normalized DimensionScore in [0, 1] with full overhead breakdown
 */
export function projectVerificationCostOverhead(
  ledger: EvalRunLedger,
): VerificationCostProjection {
  const totalEntries = ledger.length;
  if (totalEntries === 0) {
    return {
      score: {
        dimension: "verification-cost-overhead",
        score: 1,
        details: "Empty ledger — no verification overhead observed (0/0)",
      },
      breakdown: {
        totalEntries: 0,
        overheadEntries: 0,
        verificationRetryEntries: 0,
        totalVerdicts: 0,
        rejectedVerdicts: 0,
        extraVerdicts: 0,
        overheadRatio: 0,
        hasData: false,
      },
    };
  }

  let firstPrimaryPassingTerminalSeq: number | undefined;
  for (const entry of ledger) {
    if (
      entry.kind === "verdict" &&
      entry.gate === "terminal" &&
      entry.verified === true &&
      entry.pass !== "verification-retry"
    ) {
      firstPrimaryPassingTerminalSeq = entry.seq;
      break;
    }
  }

  let verificationRetryEntries = 0;
  let totalVerdicts = 0;
  let rejectedVerdicts = 0;
  let extraVerdicts = 0;
  let overheadEntries = 0;

  for (const entry of ledger) {
    const isRetry = entry.pass === "verification-retry";
    if (isRetry) verificationRetryEntries += 1;

    let isExtraVerdict = false;
    if (entry.kind === "verdict") {
      totalVerdicts += 1;
      if (!entry.verified) rejectedVerdicts += 1;
      const isBaselineTerminal =
        entry.gate === "terminal" &&
        entry.verified === true &&
        entry.seq === firstPrimaryPassingTerminalSeq;
      if (!isBaselineTerminal) {
        isExtraVerdict = true;
        extraVerdicts += 1;
      }
    }

    if (isRetry || isExtraVerdict) {
      overheadEntries += 1;
    }
  }

  const overheadRatio = Math.max(0, Math.min(1, overheadEntries / totalEntries));
  const score = Math.max(0, Math.min(1, 1 - overheadRatio));

  return {
    score: {
      dimension: "verification-cost-overhead",
      score,
      details: `Overhead: ${overheadEntries}/${totalEntries} entries (${(overheadRatio * 100).toFixed(1)}%; retryEntries=${verificationRetryEntries}, rejectedVerdicts=${rejectedVerdicts}, extraVerdicts=${extraVerdicts})`,
    },
    breakdown: {
      totalEntries,
      overheadEntries,
      verificationRetryEntries,
      totalVerdicts,
      rejectedVerdicts,
      extraVerdicts,
      overheadRatio,
      hasData: true,
    },
  };
}

// ─── Effect Scorer ────────────────────────────────────────────────────────────

/**
 * Score the Verification Cost Overhead dimension from a RunLedger within Effect.
 *
 * @param params - RunLedger entries and optional case identifier
 * @returns Effect producing a deterministic DimensionScore in [0, 1]
 */
export const scoreVerificationCostOverhead = (params: {
  readonly ledger: EvalRunLedger;
  readonly caseId?: string;
}): Effect.Effect<DimensionScore> =>
  Effect.sync(() => projectVerificationCostOverhead(params.ledger).score);

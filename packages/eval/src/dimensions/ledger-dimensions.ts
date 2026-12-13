import type {
  EvalRunLedger,
  LedgerDimensionsProjection,
} from "../types/ledger-projection.js";
import { projectContextEfficiencyRatio } from "./context-efficiency-ratio.js";
import { projectMemoryHygieneIndex } from "./memory-hygiene-index.js";
import { projectTrajectoryRecoveryRate } from "./trajectory-recovery-rate.js";
import { projectVerificationCostOverhead } from "./verification-cost-overhead.js";

/**
 * Project all four deterministic RunLedger evaluation dimensions in one pass:
 * - `context-efficiency-ratio`
 * - `verification-cost-overhead`
 * - `trajectory-recovery-rate`
 * - `memory-hygiene-index`
 *
 * Pure and non-mutating — consumes existing RunLedger facts with zero LLM calls
 * and zero runtime instrumentation overhead.
 *
 * @param ledger - Append-only RunLedger entries from an agent execution
 * @returns Individual projections plus the ordered `scores` array
 */
export function projectLedgerDimensions(
  ledger: EvalRunLedger,
): LedgerDimensionsProjection {
  const contextEfficiencyRatio = projectContextEfficiencyRatio(ledger);
  const verificationCostOverhead = projectVerificationCostOverhead(ledger);
  const trajectoryRecoveryRate = projectTrajectoryRecoveryRate(ledger);
  const memoryHygieneIndex = projectMemoryHygieneIndex(ledger);

  return {
    contextEfficiencyRatio,
    verificationCostOverhead,
    trajectoryRecoveryRate,
    memoryHygieneIndex,
    scores: [
      contextEfficiencyRatio.score,
      verificationCostOverhead.score,
      trajectoryRecoveryRate.score,
      memoryHygieneIndex.score,
    ],
  };
}

// Lift gate (canonical evaluation system, layer Lg). @unstable.
export {
  DEFAULT_LIFT_POLICY,
  DEFAULT_PROMOTION_SIGNIFICANCE_K,
  DEFAULT_STATUS_REGRESSION_PP,
  DEFAULT_STATUS_REGRESSION_RUNS,
  DEFAULT_TASK_REGRESSION_ALPHA,
  DEFAULT_TASK_REGRESSION_MIN_DROP_PP,
  DEFAULT_TASK_REGRESSION_MIN_RUNS,
  type ClassVerdict,
  type GateDecision,
  type GateVerdict,
  type LiftGateOptions,
  type LiftGateReport,
  type LiftPolicy,
  type TaskClass,
  type TierEvidence,
} from "./types.js";
export { evaluateLiftGate, LONG_HORIZON_TAG, projectTierEvidence } from "./gate.js";
export { learningEvidenceFor } from "./learning.js";
export { formatGateReceipt } from "./receipt.js";
export {
  DEFAULT_ADAPTIVE_POLICY,
  evaluateAdaptiveGate,
  parseForkPairs,
  type AdaptiveGateDecision,
  type AdaptiveGateInput,
  type AdaptiveGatePolicy,
  type AdaptiveGateVerdict,
  type AdaptiveTierVerdict,
  type EfficiencyMetric,
  type EfficiencyRead,
  type EquivalenceRead,
  type ForkPair,
  type ForkOutcome,
  type ForkRead,
  type ReviewFlag,
  type StatusMismatch,
  type StatusMismatchRead,
} from "./adaptive.js";
export {
  pooledStatusRegression,
  taskStatusRegresses,
  type PooledStatusRead,
  type StatusCounts,
  type StatusPolicy,
} from "./status.js";
export { gateOptionsFor, modelsOfReport, type GateModel, type ReportModels } from "./options.js";
export {
  fisherExactP,
  holmAdjust,
  mcnemarExactP,
  pairedLift,
  runsNeededFor,
  type McNemar,
} from "./exact.js";
export {
  gateReceiptFor,
  minRunsInReport,
  powerWarningFor,
  variantIdsIn,
} from "./on-path.js";

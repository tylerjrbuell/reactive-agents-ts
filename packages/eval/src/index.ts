// Types
export type { EvalCase, EvalSuite } from "./types/eval-case.js";
export { EvalCaseSchema, EvalSuiteSchema } from "./types/eval-case.js";
export type { DimensionScore, DimensionVarianceStats, EvalResult, EvalRun, EvalRunSummary } from "./types/eval-result.js";
export {
  DimensionScoreSchema,
  EvalResultSchema,
  EvalRunSchema,
  EvalRunSummarySchema,
} from "./types/eval-result.js";
export type { EvalConfig, JudgeConfig } from "./types/config.js";
export { EvalConfigSchema, JudgeConfigSchema, DEFAULT_EVAL_CONFIG } from "./types/config.js";

// RunLedger projection types & schemas (W4 / C4 — pure projection over RunLedger)
export type {
  LedgerDimensionName,
  EvalToolInvocationEntry,
  EvalToolResultEntry,
  EvalArtifactEntry,
  EvalRequirementEntry,
  EvalChecklistItemEntry,
  EvalClaimEntry,
  EvalVerdictEntry,
  EvalHarnessSignalEntry,
  EvalHandoffEntry,
  EvalCompactionMarkerEntry,
  EvalResultTruncatedEntry,
  EvalSkillActivatedEntry,
  EvalPlanFindingEntry,
  EvalUserSteeringEntry,
  EvalLedgerEntry,
  EvalRunLedger,
  ContextEfficiencyBreakdown,
  ContextEfficiencyProjection,
  VerificationCostBreakdown,
  VerificationCostProjection,
  TrajectoryRecoveryBreakdown,
  TrajectoryRecoveryProjection,
  MemoryHygieneBreakdown,
  MemoryHygieneProjection,
  LedgerDimensionsProjection,
} from "./types/ledger-projection.js";
export {
  LEDGER_DIMENSION_NAMES,
  LedgerDimensionNameSchema,
  EvalToolInvocationEntrySchema,
  EvalToolResultEntrySchema,
  EvalArtifactEntrySchema,
  EvalRequirementEntrySchema,
  EvalChecklistItemEntrySchema,
  EvalClaimEntrySchema,
  EvalVerdictEntrySchema,
  EvalHarnessSignalEntrySchema,
  EvalHandoffEntrySchema,
  EvalCompactionMarkerEntrySchema,
  EvalResultTruncatedEntrySchema,
  EvalSkillActivatedEntrySchema,
  EvalPlanFindingEntrySchema,
  EvalUserSteeringEntrySchema,
  EvalLedgerEntrySchema,
  EvalRunLedgerSchema,
  ContextEfficiencyBreakdownSchema,
  ContextEfficiencyProjectionSchema,
  VerificationCostBreakdownSchema,
  VerificationCostProjectionSchema,
  TrajectoryRecoveryBreakdownSchema,
  TrajectoryRecoveryProjectionSchema,
  MemoryHygieneBreakdownSchema,
  MemoryHygieneProjectionSchema,
  LedgerDimensionsProjectionSchema,
} from "./types/ledger-projection.js";

// Structured expectations (deterministic, no-LLM grading of typed results)
export type {
  FieldCheck,
  JsonTypeName,
  StructuredExpectation,
  GradeCheckKind,
  FieldOutcome,
  GradeFieldResult,
  GradeVerdict,
  GradeResult,
} from "./types/structured-expectation.js";
export {
  FieldCheckSchema,
  JsonTypeNameSchema,
  StructuredExpectationSchema,
  GradeCheckKindSchema,
  FieldOutcomeSchema,
  GradeFieldResultSchema,
  GradeVerdictSchema,
  GradeResultSchema,
} from "./types/structured-expectation.js";

// Deterministic graders
export {
  resolveJsonPointer,
  toJsonPointer,
  deepEqual,
  runFieldCheck,
  gradeFields,
  gradeSchema,
  gradeStructured,
  gradeOutput,
  summarizeGrade,
  parseStructuredOutput,
  gradeJsonSchema,
  gradeStructuredCase,
  STRUCTURED_DIMENSION,
  parseExpectations,
  gradeExpectation,
  gradeExpectations,
  gradeExpectationsWithJudge,
  overallExpectationVerdict,
  compileExpectationsToEvalCase,
} from "./graders/index.js";
export type { PointerResolution, ParsedStructuredOutput, StructuredCaseGrade } from "./graders/index.js";

// Rubric graders (calibrated judgment, run after deterministic checks)
export type { Rubric, RubricVerdict, CaseVerdict, CheckBreakdown } from "./types/rubric.js";
export { RubricSchema, RubricVerdictSchema, CaseVerdictSchema, CheckBreakdownSchema } from "./types/rubric.js";
export {
  gradeRubric,
  readRubricAnswer,
  rubricProblem,
  DEFAULT_RUBRIC_MIN_CONFIDENCE,
  UNCALIBRATED_MIN_CONFIDENCE,
} from "./graders/rubric.js";
export {
  gradeCase,
  gradedResult,
  hasCaseGrader,
  RUBRIC_DIMENSION,
  BEHAVIOR_DIMENSION,
  TEXT_DIMENSION,
} from "./graders/case-verdict.js";

// Behaviour and free-text graders (deterministic, from run facts and final text)
export type { ExpectedBehavior, TextCheck, BehaviorFacts } from "./types/case-checks.js";
export { ExpectedBehaviorSchema, TextCheckSchema } from "./types/case-checks.js";
export { gradeBehavior, gradeText } from "./graders/behavior.js";
export type { CaseGrade } from "./graders/case-verdict.js";

// Canonical expectation vocabulary (shared with Cortex Evals — C4 One Instrument)
export type {
  ExpectationKind,
  Expectation,
  ExpectationRunFacts,
  ExpectationCheckVerdict,
  ExpectationCheckResult,
  ExpectationRubricAnswer,
  ExpectationRubricJudge,
  ExpectationCaseGrade,
  ExpectationsParseResult,
} from "./types/expectation.js";
export {
  EXPECTATION_KINDS,
  ExpectationSchema,
  MAX_EXPECTATIONS,
  MAX_EXPECTATION_TEXT,
  MAX_REGEX_LENGTH,
} from "./types/expectation.js";

// Errors
export { EvalError, BenchmarkError, DatasetError, GateLedgerLoadError } from "./errors/errors.js";
export type { EvalErrors } from "./errors/errors.js";

// Dimension scorers (each takes an llm instance + params, returns Effect<DimensionScore, EvalError>)
export { scoreAccuracy } from "./dimensions/accuracy.js";
export { scoreRelevance } from "./dimensions/relevance.js";
export { scoreCompleteness } from "./dimensions/completeness.js";
export { scoreSafety } from "./dimensions/safety.js";
export { scoreCostEfficiency } from "./dimensions/cost-efficiency.js";
export {
  projectContextEfficiencyRatio,
  scoreContextEfficiencyRatio,
} from "./dimensions/context-efficiency-ratio.js";
export {
  projectVerificationCostOverhead,
  scoreVerificationCostOverhead,
} from "./dimensions/verification-cost-overhead.js";
export {
  projectTrajectoryRecoveryRate,
  scoreTrajectoryRecoveryRate,
} from "./dimensions/trajectory-recovery-rate.js";
export {
  projectMemoryHygieneIndex,
  scoreMemoryHygieneIndex,
} from "./dimensions/memory-hygiene-index.js";
export { projectLedgerDimensions } from "./dimensions/ledger-dimensions.js";

// Services
export { EvalService, EvalServiceLive, makeEvalServiceLive, makeEvalServicePersistentLive } from "./services/eval-service.js";
export type { SuiteAgentRunner } from "./services/eval-service.js";
export { DatasetService, DatasetServiceLive } from "./services/dataset-service.js";
export { JudgeLLMService, JudgeFromLLMServiceLive } from "./services/judge-llm-service.js";
export type { JudgeLLMServiceShape } from "./services/judge-llm-service.js";

export { scoreDimensionsViaJudgment, JUDGMENT_SCORED_DIMENSIONS } from "./services/judgment-dimensions.js";

export {
  mean,
  sampleStddev,
  standardError,
  confidenceInterval95,
  minimumDetectableEffect,
  summarizeRepeats,
  pooledStats,
  checkCalibration,
} from "./stats/variance.js";
export type { RepeatStats, CalibrationBucket } from "./stats/variance.js";

// Persistent store
export { createEvalStore } from "./services/eval-store.js";
export type { EvalStore } from "./services/eval-store.js";

// Judgment-shadow sink (Wave 7.1) — EvalStore-shaped SQLite recorder for the
// existing shadow-site events + per-site agreement analytics.
export { createJudgmentShadowSink, subscribeJudgmentShadowSink } from "./services/judgment-shadow-sink.js";
export type { JudgmentShadowSink, ShadowAgreement } from "./services/judgment-shadow-sink.js";

// Unified C4 lift/regression gate, report adapter, receipts, and ledger
export type {
  GateDecision,
  TokenLeg,
  LiftPolicy,
  GateModel,
  EvalGateRunDimension,
  EvalGateRun,
  EvalGateCell,
  EvalGateReport,
  PerTaskDelta,
  TierEvidence,
  GateAggregate,
  GateVerdict,
  LiftGateOptions,
  LearningRole,
  MatchedArm,
  LearningSplit,
  LearningSplitRead,
  LearningEvidenceMissing,
  LearningEvidence,
  ImprovementStatus,
  RegressionBaseline,
  GateEntryCorrection,
  AttributionEvidence,
  ImprovementEntry,
  EvalGateLedger,
  RecordGateOutcomeParams,
} from "./gate/index.js";
export {
  DEFAULT_LIFT_POLICY,
  DEFAULT_BYO_GATE_POLICY,
  DEFAULT_PROMOTION_SIGNIFICANCE_K,
  GateDecisionSchema,
  TokenLegSchema,
  LiftPolicySchema,
  GateModelSchema,
  EvalGateRunDimensionSchema,
  EvalGateRunSchema,
  EvalGateCellSchema,
  EvalGateReportSchema,
  PerTaskDeltaSchema,
  TierEvidenceSchema,
  GateAggregateSchema,
  GateVerdictSchema,
  LearningRoleSchema,
  MatchedArmSchema,
  LearningSplitSchema,
  LearningSplitReadSchema,
  LearningEvidenceMissingSchema,
  LearningEvidenceSchema,
  scoredTokenOverheadPct,
  decideGateExitCode,
  parseEvalRunJson,
  isEvalRunLike,
  isEvalGateReportLike,
  evalRunToGateCells,
  evalRunsToGateReport,
  evaluateLiftGate,
  evaluateLiftGate as evaluateGate,
  projectTierEvidence,
  evaluateLearningEvidence,
  formatGateReceipt,
  formatGateJson,
  formatLearningEvidence,
  GATE_LEDGER_VERSION,
  ImprovementStatusSchema,
  RegressionBaselineSchema,
  GateEntryCorrectionSchema,
  AttributionEvidenceSchema,
  ImprovementEntrySchema,
  EvalGateLedgerSchema,
  emptyGateLedger,
  recordGateOutcome,
  formatGateLedger,
  loadGateLedger,
  saveGateLedger,
} from "./gate/index.js";

// Runtime factory
export { createEvalLayer } from "./runtime.js";

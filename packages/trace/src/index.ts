export type * from "./events.js"
/** Load-time check of one JSONL value against its kind's schema (field types, nested shapes). */
export { isTraceEvent, checkTraceEvent } from "./events.js"
/** Verdict readers: a `warn`-severity `verified:false` is verified with warnings, not a failure. */
export { verdictRejected, verdictWarned, checkFailed } from "./verdict-severity.js"
export { TraceRecorderService, TraceRecorderServiceLive } from "./recorder.js"
export type { TraceRecorder, TraceRecorderOptions } from "./recorder.js"
export { resolveTraceDir, defaultTraceDir, effectiveTraceDir } from "./paths.js"
export { pruneTraceDir, planRunPrune, classifyProvenance, retentionPolicyFromEnv } from "./retention.js"
export type { RetentionPolicy, TraceFileInfo, TraceProvenance } from "./retention.js"
export { loadTrace, parseTrace, traceStats, sumSkippedLines } from "./replay.js"
/** A run's USD spend from its trace: the late `run-cost-finalized` total first, with completeness. */
export { runCost, renderRunCost } from "./run-cost.js"
export type { RunCost } from "./run-cost.js"
export type { Trace, TraceSkipCounts, TraceStats, SkippedLineTotals } from "./replay.js"
export {
  analyzeInterventions,
  renderInterventionReport,
  analyzeRun,
  renderRunReport,
} from "./analyze.js"
export type {
  InterventionAnalysis,
  GuardStat,
  OverlapStorm,
  FailureMode,
  AnalyzeOptions,
  RunAnalysis,
  HonestyCheck,
  CostSignal,
  ReasoningTrajectory,
  ToolOutcome,
  InterventionPressure,
  CoverageReport,
} from "./analyze.js"
export { analyzeCause, renderCause, tallyCauses, runSegmentNote, withRunSegment } from "./cause.js"
/** Split a trace file that holds several runs under one runId (a reused runId, e.g. Cortex "Continue"). */
export { runSegments, lastRunSegment } from "./segments.js"
/** Plain words and justified next steps for each failure cause (one vocabulary for every reader). */
export { CAUSE_DESCRIPTIONS, causeDescription, causeNextActions } from "./cause-description.js"
export { gateDecisionFor, guardEndedRun, runEndingGuardEvents } from "./guard-run-end.js"
export type { GuardEventLike } from "./guard-run-end.js"
export type { CauseAnalysis, CauseTally, FailureCause, CauseConfidence, CauseEvidence, RunSegmentRef } from "./cause.js"
/**
 * Zero-token harness-vs-model attribution of a failed run: is it the harness
 * configuration or the model? See {@link attributeFailure}.
 */
export { attributeFailure, renderAttribution, tallyAttributions } from "./attribution.js"
/** Honest-decline check shared by attribution and the benchmark scorer (text + tool provenance). */
export { isHonestDecline, toolProvenanceOf } from "./attribution-decline.js"
export type { ToolProvenance } from "./attribution-decline.js"
/** The one failure taxonomy: every attribution reason, and the owner of each failure cause. */
export { CAUSE_ATTRIBUTION, SUBCAUSE_ATTRIBUTION, verdictOf } from "./taxonomy.js"
/** Which harness mechanisms acted in a run, and how that changed between two cohorts. */
export { mechanismActivity, compareActivity, runsWithMechanism, eventActivityKeys } from "./activity.js"
export type { MechanismActivity, ActivityDelta, ActivityComparison } from "./activity.js"
export type {
  Attribution,
  AttributionVerdict,
  AttributionReason,
  AttributionTarget,
  AttributionTally,
  DivergenceTurn,
} from "./attribution.js"
export { aggregateCohort, compareCohorts, renderCohortDelta } from "./cohort.js"
export type { CohortStats, CohortDelta } from "./cohort.js"
/** Per-LLM-call context economy: section sizes, shipped tool schemas, window losses, and their readers. */
export {
  apportionSectionTokens,
  cachedInputTokens,
  cachedShareByToolSurfaceChange,
  isToolSurfaceChange,
  exchangeByCallId,
  exchangePurpose,
  isContextAttribution,
  isContextWindowSize,
  isToolSchemaManifest,
  isToolSurfaceAllocation,
  resolveToolSchemaBodies,
  surfaceAllocation,
} from "./context-attribution.js"
export type {
  ApportionedSection,
  CachedShareBucket,
  SurfaceChangeBucket,
  ToolSurfaceChange,
  ContextAttribution,
  ContextItemChange,
  ContextItemChangeKind,
  ContextSectionKind,
  ContextSectionSize,
  ContextWindowSize,
  TokenCountSource,
  ToolSchemaManifest,
  ToolSchemaWireSize,
  ToolAllocationReason,
  ToolAllocationRecord,
  ToolAllocatorMode,
  ToolPresentation,
  ToolSurfaceAllocation,
} from "./context-attribution.js"
export { TraceBridgeLayer } from "./layer.js"
export { toTraceEvent } from "./normalize.js"
/** Was a tool-call-end a replaced call (the harness answered it, the tool did not run)? */
export { replacedReasonOf, isReplacedCall } from "./replaced-call.js"
export { validateRationale, isRationale } from "./rationale.js"
export type { Rationale } from "./rationale.js"
export { RationaleValidationError, TraceStorageError } from "./errors.js"
export { analyzeBotFacts, renderBotFactsReport } from "./bot-facts.js"
export type {
  AnalyzeBotFactsOpts,
  BotFactsSummary,
  BotHomeRejection,
  BotHomeSummary,
  DecisionGatesSummary,
  ExpiredWaitEntry,
  OpenDecisionGate,
  PendingWaitEntry,
  WaitsSummary,
  WakeupBoundariesSummary,
  WakeupBoundaryFailure,
  WorkItemSummaryEntry,
  WorkItemTransition,
  WorkItemsSummary,
} from "./bot-facts.js"
/** Zero-token deterministic trace invariant linter (Path C Wave 8a). */
export { lintTraceEvents, lintTraceFile, clusterTraceLintResults } from "./trace-lint.js"
export type {
  TraceLintRuleId,
  TraceLintSeverity,
  TraceLintViolation,
  TraceLintOptions,
  TraceLintReport,
  TraceLintCluster,
  TraceLintClusterSummary,
} from "./trace-lint.js"

// File: src/index.ts
import { Effect } from "effect";

// ─── Types (pure type-only exports) ───
export type {
  StepMetadata,
  ReasoningStep,
} from "./types/step.js";

export type {
  ReasoningMetadata,
  ReasoningResult,
  SelectionContext,
} from "./types/reasoning.js";

export type { StrategyEffectiveness } from "./types/effectiveness.js";

/**
 * ─── Observation + TrustLevel (Sprint 3.x trust-level work) ───
 * `ObservationResult` carries categorized tool-call evidence with a `trustLevel`
 * tag (Q5 grandfather decision); `TrustLevel` schema, derivation helpers, and
 * the grandfather constants are all post-v0.9.0 surfaces.
 *
 * @unstable Sprint 3.x surface; not external-validated. May change in any
 * minor release without notice. The package itself is "stable (scoped)" in
 * apps/docs/src/data/stability.json; this surface is outside that scope.
 */
export type { ObservationResult, TrustLevel } from "./types/observation.js";
export {
  ObservationCategory,
  ResultKind,
  TrustLevel as TrustLevelSchema,
  ObservationResultSchema,
  categorizeToolName,
  deriveResultKind,
  KNOWN_TRUSTED_TOOL_NAMES,
  GRANDFATHER_TRUST_JUSTIFICATION,
} from "./types/observation.js";

export type {
  ReasoningConfig,
  ReactiveConfig,
  PlanExecuteConfig,
  TreeOfThoughtConfig,
  ReflexionConfig,
} from "./types/config.js";

// ─── Schemas (value exports — also export the type via verbatimModuleSyntax) ───
export {
  StepId,
  StepType,
  StepMetadataSchema,
  ReasoningStepSchema,
} from "./types/step.js";

export {
  ReasoningStrategy,
  ReasoningStatus,
  ReasoningMetadataSchema,
  ReasoningResultSchema,
  SelectionContextSchema,
} from "./types/reasoning.js";

export { StrategyEffectivenessSchema } from "./types/effectiveness.js";

export {
  ReasoningConfigSchema,
  ReactiveConfigSchema,
  PlanExecuteConfigSchema,
  TreeOfThoughtConfigSchema,
  ReflexionConfigSchema,
  defaultReasoningConfig,
} from "./types/config.js";

// ─── Errors ───
export {
  ReasoningError,
  StrategyNotFoundError,
  SelectionError,
  ExecutionError,
  IterationLimitError,
} from "./errors/errors.js";
export type { ReasoningErrors } from "./errors/errors.js";

// ─── Verifier (FM-4 part 2: durable string coupling) ───
export {
  VERIFIER_REJECTION_PREFIX,
  VERIFIER_ESCALATION_PREFIX,
} from "./kernel/verifier-message-prefixes.js";

// ─── Services ───
export {
  ReasoningService,
  ReasoningServiceLive,
} from "./services/reasoning-service.js";
export {
  StrategyRegistry,
  StrategyRegistryLive,
} from "./services/strategy-registry.js";
export type { StrategyFn } from "./services/strategy-registry.js";
export { STRATEGY_CATALOG } from "./services/strategy-catalog.js";
export type { StrategyCatalogEntry } from "./services/strategy-catalog.js";

// ─── Strategy Functions ───
export { executeReactive } from "./strategies/reactive.js";
export { executeReflexion } from "./strategies/reflexion.js";
export { executePlanExecute } from "./strategies/plan-execute.js";
export { fromCorePlan, toCorePlan, isCorePlan } from "./types/plan-adapters.js";
export { adoptInputPlan } from "./strategies/planning/input-plan.js";
export type { InputPlan } from "./strategies/planning/input-plan.js";
export { executeTreeOfThought } from "./strategies/tree-of-thought.js";
export { executeAdaptive } from "./strategies/adaptive.js";
export type { StrategyOutcome } from "./strategies/adaptive.js";
export { executeDirect } from "./strategies/direct.js";
export type { DirectInput } from "./strategies/direct.js";

// ─── Context Profiles ───
export {
  ModelTier,
  ContextProfileSchema,
  CONTEXT_PROFILES,
  mergeProfile,
  defaultToolDisclosureMode,
  resolveProfile,
  resolveProfileWithWindow,
  buildEnvironmentContext,
  resolveEnvTimePrecision,
  buildRules,
} from "./context/index.js";
export type {
  ContextProfile,
  StaticContextInput,
  EnvTimePrecision,
} from "./context/index.js";

// Message-window compaction + APC composer DELETED (Phase 1b, 2026-07-07) —
// dead since the RA_ASSEMBLY flip; compactHistoryStage in assembly/ is the
// live history compactor.

// ContextCurator + curate() DELETED in Sprint-1 A3 (2026-06-02). Canonical
// project() from assembly/ is the sole assembler. See spec
// wiki/Architecture/Design-Specs/2026-06-02-canonical-contracts-and-invariants.md.



// ─── Intelligent Context Synthesis (ICS) ───
export type {
  TaskPhase,
  SynthesisInput,
  SynthesizedContext,
  SynthesisConfig,
  SynthesisStrategy,
  SynthesisSignalsSnapshot,
  SynthesisEntropySignals,
} from "./context/synthesis-types.js";
export { SynthesisConfigJsonSchema } from "./context/synthesis-schema.js";
export type { SynthesisConfigJson } from "./context/synthesis-schema.js";
export { KernelMetaToolsSchema, StaticBriefInfoSchema } from "./types/kernel-meta-tools.js";
export type { KernelMetaToolsConfig } from "./types/kernel-meta-tools.js";

// ─── RunContract — the goal compiler (meta-loop Phase 4a) ───
// The FIRST node of the meta-loop DAG: the typed, frozen answer to "what does
// DONE mean for this run", grafted onto the live PostCondition vocabulary.
// Consumed by Wave B/4b (terminal gate check 2.5, receipts, projector).
export {
  compileRunContract,
  mergeLlmRequirements,
  withRequirements,
} from "./kernel/contract/run-contract.js";
export { computeDeliverableReport } from "./kernel/contract/deliverable-report.js";
// Canonical step factories — the runtime's inline agent loop mints the same
// action/observation ledger pairs the kernel act phase writes, so deliverable
// receipts verify on the engine path too (2026-07-11 inline-loop fix).
export { makeStep } from "./kernel/capabilities/sense/step-utils.js";
// `buildStrategyResult` is deliberately NOT re-exported here (cascade Task 5).
// It stays a module-level export of `step-utils.ts` for exactly one consumer —
// `finalize-result.ts`, which wraps it in the terminal mint. Publishing it would
// hand callers an un-judged result constructor and reopen the bypass the brand
// on `JudgedReasoningResult` exists to close.
export { finalizeStrategyResult } from "./kernel/capabilities/sense/finalize-result.js";
export type { JudgedReasoningResult } from "./kernel/capabilities/sense/finalize-result.js";
export { makeObservationResult } from "./kernel/utils/observation-helpers.js";
export { getRecoveryHint } from "./kernel/capabilities/act/tool-execution.js";
export type {
  RunContract,
  TaskRequirement,
  RequirementSpec,
  RequirementKind,
  DeliverableSpec,
  Constraint,
  AcceptanceTier,
  CompileRunContractOptions,
} from "./kernel/contract/run-contract.js";
export {
  extractCurrentTurn,
  HISTORY_BLOCK_MARKER,
  CURRENT_MESSAGE_MARKER,
  NEW_REQUEST_MARKER,
} from "./kernel/contract/current-turn.js";
export type { CurrentTurn } from "./kernel/contract/current-turn.js";
export { decomposeRequirements, shouldDecompose } from "./kernel/contract/decompose.js";
export type { DecomposeOptions } from "./kernel/contract/decompose.js";

// ─── RunLedger — the append-only event store (meta-loop Phase 4b / task C1) ───
// The SECOND node of the meta-loop DAG: the typed, append-only record of what
// HAPPENED, grown FROM steps[] via dual-emit. The substrate later waves project
// from (Assessment evidence deltas, Projector renders, Control re-entry).
// Consumed by C2 (artifact entries), C3 (evidence facets), D1 (projector),
// B2/receipt (deliverables), and Arc-1 convergence (C1b — trace/EventBus rebase).
export {
  appendEntry,
  appendEntries,
  entriesOfKind,
  nextSeq,
  ledgerSize,
  projectRunLedgerFromEntries,
} from "./kernel/ledger/run-ledger.js";
// Wave C.2 — a run outlives ONE kernel call: the engine's auxiliary passes and a
// sub-agent's whole run merge into the run-scoped ledger through these.
export { mergePassLedger, entriesOfPass } from "./kernel/ledger/run-scope.js";
export type { LedgerPass } from "./kernel/ledger/run-scope.js";
export type {
  RunLedger,
  LedgerEntry,
  LedgerEntryKind,
  LedgerEntryInput,
  ToolInvocationEntry,
  ToolResultEntry,
  ArtifactEntry,
  RequirementEntry,
  RequirementStatus,
  ClaimEntry,
  VerdictEntry,
  HarnessSignalEntry,
  CompactionMarkerEntry,
  ModelEscalationEntry,
  ModelEscalationSignal,
  GrantCreatedEntry,
  GrantMatchedEntry,
  GrantExpiredEntry,
  GrantRevokedEntry,
} from "./kernel/ledger/run-ledger.js";
export type { ModelEscalationConfig } from "./kernel/policy/model-escalation.js";
export { modelEscalationsOf } from "./kernel/policy/model-escalation.js";
export { projectStepsToLedger, stepToEntries } from "./kernel/ledger/step-projection.js";
export type { LedgerSinkTarget } from "./kernel/ledger/ledger-sink.js";
export { deriveArtifactEntries, artifacts } from "./kernel/ledger/artifact-projection.js";
export {
  recordTerminalVerdict,
  recordEvidenceClaims,
  recordRequirementsDeclared,
  recordRequirementTransitions,
  recordGrantCreated,
  recordGrantMatched,
  recordGrantExpired,
  recordGrantRevoked,
} from "./kernel/ledger/emit.js";

// ─── RunAssessment — the progress estimator (meta-loop Phase 5a / task E1) ───
// The THIRD node of the meta-loop DAG: the pure perception of where the run
// stands — requirements satisfied/outstanding, deliverables produced/missing,
// the one evidenceDelta progress currency, run phase, pace band, windowed health.
// Recomputed each iteration; the ONE HOME for run-progress counters (spec §2).
// Consumed by E2 (guards read these fields — the D2 kill), E3 (pace actions),
// F (control plane proposals), G (policy recompile).
export { assess, PACE_ECONOMIZE, PACE_TRIAGE, PACE_TERMINAL } from "./kernel/assessment/assess.js";
export type {
  RunAssessment,
  RequirementAssessment,
  DeliverableAssessment,
  ArtifactRef,
  PaceAssessment,
  PaceBand,
  RunHealth,
  RunPhase,
  BudgetState,
} from "./kernel/assessment/assess.js";
export type { TerminalVerdictFact } from "./kernel/ledger/emit.js";

// ─── Progress arbiter (design law #5 / W4.7) ─────────────────────────────────
// The ONE SUBSTANTIVE vs NON-PROGRESS predicate every progress consumer derives
// from (loop-detector patterns a/c/d/e, assess() evidenceDelta). Exported so the
// replay-lane fixture pin can assert the thrash classification against the frozen
// trace. `detectLoop` is exported for the same fixture pin.
export {
  classifyToolResult,
  classifyActionStep,
  classifyOutput,
  creditsEvidence,
  contentIsNoOp,
  isMetaTool,
  isPseudoTool,
  actionToolName,
} from "./kernel/assessment/progress-arbiter.js";
export type {
  ProgressClass,
  NonProgressKind,
  ProgressVerdict,
  ObservationLike,
} from "./kernel/assessment/progress-arbiter.js";
export { detectLoop } from "./kernel/capabilities/reflect/loop-detector.js";
export type { LoopDetectorOptions } from "./kernel/capabilities/reflect/loop-detector.js";
export { CHECKLIST_SYSTEM_LINE, type ChecklistGuidanceOptions } from "./kernel/capabilities/reflect/checklist-reminder.js";
// W4.5 — the loop pattern id + the deterministic escalation ladder.
export { detectLoopPattern } from "./kernel/capabilities/reflect/loop-detector.js";
export type { LoopDetection, LoopPatternId } from "./kernel/capabilities/reflect/loop-detector.js";
export {
  KERNEL_STRATEGY_CANDIDATES,
  DEFAULT_STRATEGY_LADDER,
  isDefaultCandidateSet,
  selectLadderStrategy,
} from "./kernel/capabilities/reflect/strategy-ladder.js";

// ─── HarnessPlan — the policy compiler (meta-loop Phase 6 / task G1) ──────────
// The adaptive crown (convergence ruling C6). Compiles the per-run harness config
// from capability + calibration + contract.horizon + task classification; withers
// become plan overrides; recompiles mid-run on RunAssessment (deepen/lean).
export {
  compileHarnessPlan,
  applyExplicitOverrides,
  recompileOnAssessment,
  toGatewayBudgetClass,
  resolveScaffoldingPolicy,
  MAX_SCAFFOLDING,
} from "./kernel/policy/harness-plan.js";
export type {
  HarnessPlan,
  HarnessPlanInputs,
  HarnessBudgetPlan,
  HarnessGuardPlan,
  PlanOverrides,
  PlanStrategy,
  PlanBudgetClass,
  ScaffoldingTier,
  ScaffoldingPolicy,
  MemoryPosture,
  PlanSource,
  RecompileResult,
  RecompileDirection,
  RecompileOptions,
} from "./kernel/policy/harness-plan.js";
export {
  TIER_PROFILES,
  DEFAULT_TIER_FALLBACK,
  isModelTier,
  resolveTierProfile,
} from "./kernel/policy/tier-profiles.js";
export type {
  TierProfile,
  TierProfileOverrides,
  TierProfilePlanInputs,
  TierToolDisclosureMode,
  ResolvedContextEconomy,
  ResolvedTierProfile,
} from "./kernel/policy/tier-profiles.js";
export { deriveDeliverablePaths } from "./kernel/capabilities/verify/derive-conditions.js";
export { classifyTaskHorizon, classifyHorizon } from "./kernel/capabilities/comprehend/task-horizon.js";
export type { TaskHorizon, TaskHorizonClassification } from "./kernel/capabilities/comprehend/task-horizon.js";

// ─── Shared Utilities ───
export { filterToolsByRelevance } from "./kernel/capabilities/attend/tool-formatting.js";
export { planNextMoveBatches } from "./kernel/capabilities/decide/tool-gating.js";
// Block-mode approval gate (Durable HITL, Phase D). `wrapApprovalDecider` lifts
// the runtime's `.withApprovalPolicy({ onApprove })` callback into the kernel's
// Effect-returning decider; the types are the public surface the runtime maps.
export { resolveBlockApproval, wrapApprovalDecider } from "./kernel/capabilities/act/approval-gate.js";
export type {
  ApprovalCallback,
  ApprovalDecision,
  ApprovalMode,
  BlockApprovalDecider,
  BlockApprovalOutcome,
  PendingApproval,
  // The one approval-policy shape, in its three pipeline stages. The runtime
  // types its author/config surfaces from these rather than re-declaring them.
  AuthoredApprovalPolicy,
  ConfiguredApprovalPolicy,
  ResolvedApprovalPolicy,
} from "./kernel/capabilities/act/approval-gate.js";
export type { AwaitingApprovalMeta } from "./kernel/capabilities/act/detach-gate.js";
export type { ApprovalDecisionInput } from "./kernel/loop/runner-resume-reentry.js";
// Audit G6: which approval policies code-action refuses (gated callable tool,
// command rules with a callable shell tool, or a requireFor predicate). UIs use
// it to warn before a run with the same rule the strategy applies.
export { codeActionApprovalConflict } from "./strategies/code-action/approval-scope.js";
export type { CodeActionApprovalConflict } from "./strategies/code-action/approval-scope.js";
export type { ToolSchema, ToolParamSchema } from "./kernel/capabilities/attend/tool-formatting.js";
export type { KernelMessage, EntropyScoreLike, KernelState } from "./kernel/state/kernel-state.js";

// ─── Durable-execution codec (v0.12.0 track 1) ───
// Lossless KernelState ⇄ JSON-string codec. The runtime resume path (Phase C2)
// persists serialized snapshots and re-materializes them onto
// KernelInput.resumeState; re-exported here so @reactive-agents/runtime can
// deserialize without reaching into reasoning's deep paths.
export {
  serializeKernelState,
  deserializeKernelState,
  KERNEL_CODEC_VERSION,
} from "./kernel/state/kernel-codec.js";
// Canonical KernelInput assembly (FM-I #195) — strategies merge their run-wide
// cross-cutting bundle with a per-pass bundle here instead of hand-building
// literals that silently drop {harnessPipeline, budgetLimits, calibration, …}.
export { buildKernelInput } from "./kernel/state/build-kernel-input.js";
export type { CrossCuttingInput, PerPassInput } from "./kernel/state/build-kernel-input.js";
// ─── RunEnvelope — the run-wide cross-cutting carrier (cascade Task 1) ───
// ONE service, two named sub-records (policy = judgment inputs, rails = repair
// inputs) so strategies stop threading HITL/fabricationGuard/grounding/
// stallPolicy by hand and can no longer silently drop them.
export {
  RunEnvelope,
  buildRunEnvelope,
  emptyRunEnvelope,
  provideTestEnvelope,
} from "./kernel/envelope/run-envelope.js";
export type {
  RunEnvelopeData,
  RunEnvelopePolicy,
  RunEnvelopeRails,
  BuildRunEnvelopeOptions,
} from "./kernel/envelope/run-envelope.js";
// Live ask-user rail (`RunEnvelope.rails.askUser`): the host answers request_user_input inline.
export type {
  AskUserRail,
  AskUserRequest,
  AskUserOutcome,
  UserInteractionKind,
} from "./kernel/capabilities/act/user-interaction.js";
export {
  META_TOOLS,
  INTROSPECTION_META_TOOLS,
  HARNESS_PSEUDO_TOOLS,
  KERNEL_INLINE_ENTROPY_STRATEGIES,
  scoresEntropyInline,
} from "./kernel/state/kernel-constants.js";
export {
  backgroundChildrenSlot,
  formatJoinedBackgroundChildren,
  type BackgroundChildrenJoiner,
  type BackgroundChildrenJoinItem,
  type BackgroundChildrenJoinResult,
} from "./kernel/utils/background-children.js";
// ─── HarnessConfig — the typed per-agent harness control surface (W3) ───
export { DEFAULT_TOOL_SCHEMA_BUDGET, MIN_TOOL_SCHEMA_BUDGET } from "./harness-config.js";
// ─── Tool schema allocator: one owner of the tools array's size per turn ───
// Presentation / reason / mode types are core's (`ToolPresentation`,
// `ToolAllocationReason`, `ToolAllocatorMode` from @reactive-agents/core).
export { allocateToolSchemas, toSurfaceAllocation } from "./kernel/capabilities/reason/tool-schema-allocator.js";
export type {
  ToolAllocationEntry,
  ToolSchemaAllocation,
} from "./kernel/capabilities/reason/tool-schema-allocator.js";
export { resolveHarnessConfig, defaultResolvedHarness, thinHarness, fromDisclosureMode,resolveActOrAnswer, actOrAnswerIsDefault, resolveRunStartHarness, llmRecoveryBudgetOf, DEFAULT_LLM_RECOVERY_BUDGET, repetitionBackstopCalls, DEFAULT_REPETITION_BACKSTOP_FRACTION, GUARD_IDS, isGuardId, THINK_GUARD_IDS, isThinkGuardId } from "./harness-config.js";
export type {
  HarnessConfig,
  ResolvedHarness,
  GuardId,
  ThinkGuardId,
  ToolDisclosureMode,
  ActOrAnswerMode,
  ActOrAnswerSetting,
  ActOrAnswerCalibration,
  ActOrAnswerSource,
  ResolvedActOrAnswer,
  RepetitionBackstop,
} from "./harness-config.js";
// Resource meter (harness switch `resourceMeter`, default OFF): the per-iteration reading, its line and the 25-token cap.
export {
  readResourceMeter,
  renderResourceMeter,
  capResourceMeterText,
  RESOURCE_METER_TOKEN_CAP,
  type ResourceMeterState,
  type ResourceMeterProjection,
} from "./assembly/resource-meter.js";
// Per-run act-or-answer counts (`result.metadata.extensions.actOrAnswer`), read by calibration learning.
export { actOrAnswerTally, sumActOrAnswerTally, type ActOrAnswerTally } from "./kernel/capabilities/reason/act-or-answer-tally.js";
// The single tool-policy gate (P0-4 / boundary B1). Exported so the ENGINE's
// inline agent loop can delegate to the same decision the kernel act path uses,
// instead of running an independent allow/deny implementation — or, as was the
// case until 2026-07-28, none at all.
export { evaluateToolPolicy, forbiddenToolsFromContract, type ToolPolicy, type ToolPolicyDecision } from "./kernel/capabilities/act/tool-observe.js";
// Termination meta-tool name (NOT in META_TOOLS) — exported so runtime receipt
// derivation (Arc 1 Task 8) can exclude it from grounding evidence without a
// hardcoded copy that could drift.
export { ABSTAIN_TOOL_NAME } from "./kernel/capabilities/act/meta-tool-handlers.js";
export { extractOutputFormat } from "./kernel/capabilities/comprehend/task-intent.js";
export { asksForComputedAggregate } from "./kernel/capabilities/comprehend/compute-offload.js";
export { classifyTask } from "./kernel/capabilities/comprehend/task-classification.js";
export type { TaskClassification } from "./kernel/capabilities/comprehend/task-classification.js";
export { classifyTaskComplexity } from "./kernel/capabilities/comprehend/task-complexity.js";
export type { TaskComplexityClassification, PreTaskComplexity } from "./kernel/capabilities/comprehend/task-complexity.js";
export { assembleOutput, extractCodeBlocks } from "./kernel/loop/output-assembly.js";
export type { TaskIntent, OutputFormat } from "./kernel/capabilities/comprehend/task-intent.js";
export { buildOracleNudge } from "./kernel/capabilities/decide/oracle-nudge.js";
export type { OracleNudgeContext } from "./kernel/capabilities/decide/oracle-nudge.js";

// ─── Termination Oracle (CHANGE A — Verdict-Override) ───
export {
  evaluateTermination,
  defaultEvaluators,
  controllerSignalVetoEvaluator,
} from "./kernel/capabilities/decide/arbitrator.js";
export type {
  TerminationContext,
  TerminationDecision,
  TerminationSignalEvaluator,
  SignalVerdict,
} from "./kernel/capabilities/decide/arbitrator.js";

// ─── Arbitrator — Sole Termination Authority (Sprint 3.3 — closes G-5) ───
export {
  arbitrate,
  applyTermination,
  arbitrateAndApply,
  arbitrationContextFromState,
} from "./kernel/capabilities/decide/arbitrator.js";
export type {
  TerminationIntent,
  Verdict,
  ArbitrationContext,
} from "./kernel/capabilities/decide/arbitrator.js";
// The run's tool evidence an ArbitrationContext carries (one value per run, from the ledger).
export { NO_TOOL_EVIDENCE, toolEvidence } from "./kernel/capabilities/verify/requirement-state.js";
export type { ToolEvidence } from "./kernel/capabilities/verify/requirement-state.js";

// ─── Verifier (Sprint 3.2 — Verify capability promotion) ───
export {
  defaultVerifier,
  contextFromObservation,
  checkSeverity,
  resolveResultSeverity,
} from "./kernel/capabilities/verify/verifier.js";
export { noopVerifier } from "./kernel/capabilities/verify/noop-verifier.js";
// The runtime's result-boundary verification (2026-07-12) publishes the same
// VerifierVerdictEmitted event the kernel does — one trace vocabulary, so
// `rax:diagnose` sees verdicts on strategy + inline paths too.
export { emitVerifierVerdict } from "./kernel/utils/diagnostics.js";
// The kernel's terminal verdict, stamped on the run result for the runtime boundary to reuse.
export { kernelVerdictOf, hashVerifiedOutput, isKernelVerdict } from "./kernel/capabilities/verify/terminal-verdict-stamp.js";
export type { KernelVerdict } from "./kernel/capabilities/verify/terminal-verdict-stamp.js";
export type {
  Verifier,
  VerificationContext,
  VerificationCheck,
  VerificationResult,
  VerificationSeverity,
} from "./kernel/capabilities/verify/verifier.js";

// ─── Structured Output ───
/** @deprecated Compatibility type retained after infer-required-tools removal. */
export interface ToolSummary {
  readonly name: string;
  readonly description: string;
  readonly parameters: readonly {
    name: string;
    type: string;
    description: string;
    required: boolean;
  }[];
  readonly cardinality?: "single" | "batch" | "per-entity";
}

/** @deprecated Compatibility type retained after infer-required-tools removal. */
export interface InferRequiredToolsConfig {
  readonly taskDescription: string;
  readonly availableTools: readonly ToolSummary[];
  readonly systemPrompt?: string;
}

/** @deprecated Compatibility type retained after infer-required-tools removal. */
export interface ToolClassificationResult {
  readonly required: readonly string[];
  readonly relevant: readonly string[];
  readonly requiredToolQuantities: Readonly<Record<string, number>>;
}

/**
 * @deprecated LLM-driven tool-relevance classification was removed (Catalyst 2.0 Spike 2 Rank #6:
 * 0pp lift at +25%–167% token cost). Retained as a zero-cost no-op for API compatibility;
 * declare explicit `requiredTools` instead.
 */
export const classifyToolRelevance = (
  _config: InferRequiredToolsConfig,
): Effect.Effect<ToolClassificationResult, never, never> =>
  Effect.succeed({ required: [], relevant: [], requiredToolQuantities: {} });
export { toSchemaContract } from "./structured-output/schema-contract.js";
export type { SchemaContract, SchemaIssue, SchemaValidationResult } from "./structured-output/schema-contract.js";
export { extractStructuredOutput } from "./structured-output/pipeline.js";
export type { StructuredOutputConfig, StructuredOutputResult } from "./structured-output/pipeline.js";
export { StructuredOutputExtractionError } from "./structured-output/provenance.js";
export type {
  StructuredOutputReport,
  StructuredOutputLayer,
  StructuredOutputFailureKind,
  StructuredFieldError,
  JsonRepairStep,
  NativeOutcome,
} from "./structured-output/provenance.js";
export { groundedExtract } from "./structured-output/grounded/grounded-extract.js";
export type { GroundedInput, GroundedOutput } from "./structured-output/grounded/grounded-extract.js";
export { groundFields } from "./structured-output/grounded/field-provenance.js";
export type { GroundResult } from "./structured-output/grounded/field-provenance.js";
export { buildEvidenceCorpusFromSteps, detectFabricatedMeasurement, resolveFabricationGuardMode } from "./kernel/capabilities/verify/evidence-grounding.js";
export type { FabricationGuardMode } from "./kernel/capabilities/verify/evidence-grounding.js";
export { extractUrls, validateCitations } from "./kernel/capabilities/verify/citation-policy.js";
export type { CitationValidationResult } from "./kernel/capabilities/verify/citation-policy.js";
export { DEFAULT_STALL_POLICY } from "./kernel/state/kernel-state.js";
export { stallThresholdInForce, DEFAULT_STALL_THRESHOLD, DEFAULT_STALL_THRESHOLD_WITH_CONTROLLER } from "./kernel/state/stall-policy.js";
// The long-horizon guard scaling a run uses (`undefined` off the profile); with
// `stallThresholdInForce` it gives the stall threshold a run-started record names.
export { resolveHorizonProfile } from "./kernel/loop/runner-helpers/horizon-profile.js";
export type { HorizonProfile } from "./kernel/loop/runner-helpers/horizon-profile.js";
export type { StallPolicy } from "./kernel/state/kernel-state.js";
export { parsePartial } from "./structured-output/partial-parse.js";
export { stripThinking } from "./kernel/utils/stream-parser.js";

// ─── React Kernel (public entrypoint for callers that drive the kernel directly) ───
/**
 * Public composable-kernel extension surface (W0.4a): `makeKernel` builds a
 * `ThoughtKernel` from a substitutable `Phase` pipeline; `Guard` and
 * `MetaToolHandler` type the act-stage interception and meta-tool dispatch
 * hooks; `KernelContext` is what every phase/handler receives. These were
 * previously reachable only through the docs' repo-relative imports.
 */
export { executeReActKernel, reactKernel, makeKernel } from "./kernel/loop/react-kernel.js";
export type {
  KernelInput,
  ReActKernelInput,
  ReActKernelResult,
  SkillsContext,
  KernelContext,
  Phase,
  ThoughtKernel,
} from "./kernel/state/kernel-state.js";
export type { Guard } from "./kernel/capabilities/act/guard.js";
export type { MetaToolHandler } from "./kernel/capabilities/act/meta-tool-handlers.js";

// ─── Runtime ───
export { createReasoningLayer } from "./runtime.js";

// ─── Observable LLM (Task 7 — direct-LLM-call observability) ───
export { makeObservableLLM } from "./kernel/observable-llm.js";

// ─── Run-scoped budget meter (Issue #231 — run-level budget enforcement) ───
export {
  CurrentRunBudget,
  addRunSpend,
  costSumOf,
  isRunMeterSettled,
  makeRunBudgetMeter,
  settleRunMeter,
  withRunBudgetMeter,
} from "./kernel/run-budget.js";
export type { RunBudgetMeter, RunBudgetSpend } from "./kernel/run-budget.js";

// ─── LLM Gateway (Overhaul Phase 1 — single mediated model-call path) ───
export {
  gatewayComplete,
  gatewayStream,
  resolveOutputBudget,
  applyPlanBudgetClass,
  CurrentModelRouting,
  type LlmCallIntent,
  type LlmPurpose,
  type BudgetClass,
  type GatewayRequest,
} from "./kernel/llm-gateway.js";

// ─── Purpose→tier model routing (meta-loop Phase 6 / task G2) ─────────────────
export {
  mapPurposeToTier,
  resolveRoutedModel,
  type RoutingTier,
  type ModelRoutingPool,
} from "./kernel/policy/purpose-routing.js";

// Tool-result compression — shared budget-aware summarizer, reused outside
// the kernel by anything that needs the same tool-observation shape (e.g.
// packages/runtime's judgment includeContext auto-merge).
export {
  compressToolResult,
  type CompressResult,
} from "./kernel/capabilities/attend/tool-formatting.js";

// Harness killswitch resolution — one place decides what each env flag means.
export {
  lazyDisclosureEnabled,
  toolDiscoveryEnabled,
  verboseRulesEnabled,
  recencyBudgetCharsOverride,
  toolResultBudgetCharsOverride,
  rationaleAuditEnabled,
  treeOfThoughtExploreBudgetMs,
  assemblyDebugEnabled,
  promptDumpPathPrefix,
} from "./harness-flags.js";

// ─── Guidance channel writers (resume callers append corrective guidance) ───
export { appendGuidanceText, contributeGuidance } from "./kernel/state/guidance-channel.js";
export type { PendingGuidance, GuidanceSignal, GuidanceTextKind } from "./kernel/state/guidance-channel.js";

// ─── Loop-stop record + resume (public surface for runtime resume) ───
export {
  buildLoopStopRecord,
  buildStopRecordFromSerialized,
  resumeFromStop,
  isLoopStopped,
  isLoopStopReason,
  resumeMaxIterations,
  loopResumeGuidanceText,
} from "./kernel/loop/loop-stop.js";
export type { LoopStopRecord, LoopStopToolDone } from "./kernel/loop/loop-stop.js";
export { isUserStopReason } from "./kernel/loop/terminate-reason.js";
export { USER_STOP_CRITERION } from "./kernel/state/terminal-outcome.js";
// Receipt facts on the terminal outcome (tool calls, interventions, deliverables):
// the rules the runtime's trust receipt reads instead of rebuilding.
export {
  isSubstantiveReceiptTool,
  outputDeliverableChecks,
  receiptDeliverables,
  receiptToolCallsFromLedger,
  regradeOutputDeliverables,
  terminalReceiptFacts,
  toolCallTarget,
} from "./kernel/state/terminal-receipt-facts.js";
export type {
  OutputDeliverableCheck,
  ReceiptLedgerEntryLike,
  ReceiptToolCall,
  TerminalReceiptFacts,
} from "./kernel/state/terminal-receipt-facts.js";

// ─── Durable ChatSession Projector & Dual-Tier Compaction (Wave 2: Item 349) ───
export {
  SessionProjector,
  projectSession,
  evaluateSessionCompaction,
  buildCompactBoundaryEntry,
} from "./assembly/session-projector.js";
export type {
  SessionVolatileTurnContext,
  SessionTier,
  SessionCompactionStrategy,
  SessionCompactionEvaluation,
  SessionSpilloverRecord,
  SessionProjectionPolicy,
  SessionProjectionInput,
  SessionProjection,
  BuildCompactBoundaryParams,
} from "./assembly/session-projector.js";

// ─── Claimed-Identifier Extraction & Grounding (GH #611) ───
export {
  extractIdentifiers,
  ungroundedIdentifiers,
  identifierGroundingText,
  identifierGroundingOfRun,
} from "./kernel/capabilities/verify/claimed-identifiers.js";
export type { IdentifierSources } from "./kernel/capabilities/verify/claimed-identifiers.js";

// ─── Domain tool outcome & policy-refusal truth helpers (QA P0-1) ───
export {
  isPolicyRefusalText,
  isPolicyRefusedLedgerResult,
  isPolicyRefusedLedger,
  hasAllDomainToolCallsFailedOrDenied,
  summarizeLedgerToolOutcomes,
  matchExplicitFailureOutput,
  isExplicitFailureOutput,
  describeUnrecoveredFailure,
  isUnrecoveredFailureRun,
} from "./kernel/capabilities/verify/policy-refused.js";
export type {
  LedgerToolOutcomeEntryLike,
  LedgerToolOutcomeSummary,
  UnrecoveredFailureInput,
} from "./kernel/capabilities/verify/policy-refused.js";

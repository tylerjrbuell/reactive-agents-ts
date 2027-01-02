// ─── Types ───
export type {
  LifecyclePhase,
  HookTiming,
  AgentState,
  ExecutionContext,
  ToolResult,
  LifecycleHook,
  EngineLifecycleHook,
  KernelTurnLifecycleHook,
  KernelTurnErrorLifecycleHook,
  KernelTurnHookContext,
  KernelTurnErrorHookContext,
  KernelTurnPhase,
  EngineLifecyclePhase,
  ReactiveAgentsConfig,
  ReasoningOptions,
  ModelParams,
  ModelParamsInput,
  MetaToolsConfig,
  HarnessSkillConfig,
  RecallConfig,
  FindConfig,
  PulseConfig,
  CalibrationMode,
} from "./types.js";

export type { JudgeInput } from "./reactive-agent.js";
export type { ServeA2AOptions, ServeA2AHandle, ServeMcpOptions, ServeMcpHandle, ServeMcpStdioOptions, ServeMcpStdioHandle, ServeMcpRunOptions } from "./agent/serve-facade.js";
export type { AuthInfo, McpOAuthOptions, OAuthTokenVerifier } from "@reactive-agents/mcp-server";
export type { JudgmentModel } from "@reactive-agents/judgment";
export type {
  JudgeRankCandidate,
  JudgeRankOptions,
  JudgeRankQuestion,
  JudgeRankResult,
} from "./judgment-rank.js";
export { DEFAULT_JUDGE_RANK_CHUNK_CAP } from "./judgment-rank.js";
export type { JudgmentShadowOptions } from "./judgment-autoshadow.js";

// ─── Schemas ───
export {
  LifecyclePhase as LifecyclePhaseSchema,
  HookTiming as HookTimingSchema,
  AgentState as AgentStateSchema,
  ExecutionContextSchema,
  ToolResultSchema,
  ReactiveAgentsConfigSchema,
  ModelParamsSchema,
  defaultReactiveAgentsConfig,
} from "./types.js";

// ─── Errors ───
export {
  ExecutionError,
  HookError,
  MaxIterationsError,
  GuardrailViolationError,
  BudgetExceededError,
  KillSwitchTriggeredError,
  BehavioralContractViolationError,
  DurableRunNotFoundError,
  DurableConfigMismatchError,
  RunNotResumableError,
  ToolsOptionError,
  ModelOptionError,
  PersonaOptionError,
  UnsupportedModalityError,
  ProviderKeyMissingError,
  unwrapError,
  unwrapErrorWithSuggestion,
  errorContext,
  type RuntimeErrors,
  type ErrorContext,
} from "./errors.js";
export { AgentRunError } from "./errors/agent-run-error.js";
export { StructuredOutputError, OutputSchemaError } from "./errors/structured-output-error.js";
export { PlanNoStepsError } from "./errors/plan-no-steps-error.js";
export { PlanInvalidError } from "./errors/plan-invalid-error.js";
export type { PlanRunOptions, PlanRunOption, PlanStepInput, PlanExecuteOptions } from "./agent/plan-facade.js";
export type { RunSignalOption } from "./agent/run-contract.js";
export type { PlanExecutorStrategy } from "./agent/plan-executor.js";
export { SubAgentInputError, SubAgentParametersError } from "./errors/sub-agent-parameters-error.js";
export { isJsonSchemaObject, type JsonSchemaObject, type OutputSchemaInput, type AnyOutputSchema } from "./engine/finalize/json-schema-contract.js";
export type { DeepPartial, OutputSchemaOptions } from "./builder/types.js";
export type { UserInteractionOptions } from "./builder/withers/horizon-contract.js";

// ─── Services ───
export { LifecycleHookRegistry, LifecycleHookRegistryLive } from "./hooks.js";

export { ExecutionEngine, ExecutionEngineLive, checkAllowedToolsMismatch } from "./execution-engine.js";

// ─── Runtime ───
export { createRuntime, createLightRuntime, buildLightRuntimeConfig } from "./runtime.js";
export {
  FULL_RUNTIME_PROFILE,
  LIGHT_RUNTIME_PROFILE,
  RUNTIME_PROFILES,
} from "./runtime-profile.js";
export type {
  RuntimeProfileId,
  RuntimeProfileDescriptor,
  RuntimeProfileFixedOverrides,
} from "./runtime-profile.js";
export type { RuntimeOptions, MCPServerConfig, LightRuntimeOptions } from "./runtime.js";
export { buildToolPolicyLayer } from "./runtime-policy-layer.js";
export type {
  PolicyOptions,
  RuntimeToolPolicyOptions,
  NetworkEgressPolicyOptions,
  ToolPolicyIdentityOptions,
  ToolPolicyCostOptions,
} from "./runtime-policy-layer.js";
export {
  BOT_HOME_SCHEMA_VERSION,
  BotHomePolicyCompileError,
  BotHomeToolActionSchema,
  BotHomeToolScopeSchema,
  BotHomeToolRuleSchema,
  BotHomeToolRulesSchema,
  BotHomeBudgetLimitsSchema,
  BotHomeCostBudgetSchema,
  BotHomeToolDefaultsSchema,
  BotHomeBudgetsSchema,
  BotHomeQuietHoursSchema,
  BotHomeWakeSchema,
  BotHomeIdentitySchema,
  BotHomeModelRefSchema,
  BotHomeModelsSchema,
  BotHomeAutonomySchema,
  BotHomeManifestSchema,
  compileBotHomePolicy,
} from "./bot-home-policy.js";
export type {
  BotHomePolicyCompileErrorReason,
  BotHomeToolAction,
  BotHomeToolScope,
  BotHomeToolRule,
  BotHomeToolRules,
  BotHomeBudgetLimits,
  BotHomeCostBudget,
  BotHomeToolDefaults,
  BotHomeBudgets,
  BotHomeQuietHours,
  BotHomeWake,
  BotHomeIdentity,
  BotHomeModelRef,
  BotHomeModels,
  BotHomeAutonomy,
  BotHomeManifest,
  CompileBotHomePolicyOptions,
  CompiledBotHomeIdentity,
  CompiledBotHomeCost,
  CompiledBotHomeQuietHours,
  CompiledBotHomeWake,
  CompiledBotHomeModels,
  CompiledBotHomePolicy,
} from "./bot-home-policy.js";

export { resolveSynthesisConfigForStrategy, withoutStrategyIcsOverrides } from "./synthesis-resolve.js";
export type { ReasoningSynthesisResolutionInput } from "./reasoning-synthesis-fields.js";
export { ReasoningOptionsJsonSchema } from "./reasoning-options-schema.js";
export type { ReasoningOptionsEncoded } from "./reasoning-options-schema.js";

// ─── Capability Manifest (dynamic surface for Cortex / any UI) ───
export { getCapabilityManifest } from "./capability/manifest.js";
export type {
  CapabilityManifest,
  StrategyDescriptor,
  BuilderMethodDescriptor,
  ConfigFieldDescriptor,
} from "./capability/manifest.js";

// ─── Builder (Primary Public DX) ───
export {
  ReactiveAgents,
  ReactiveAgentBuilder,
  deriveGoalAchieved,
} from "./builder.js";
export { ReactiveAgent, type ReactiveAgentRuntimeR } from "./reactive-agent.js";
// Multimodal task input: `agent.run([{ type: "text", ... }, { type: "image", ... }])`.
export { modelInputCapabilities, taskInputText, taskInputParts } from "./agent/task-input.js";
export type { TaskInput, ModelInputCapabilities } from "./agent/task-input.js";

// ─── Declarative front door (dual API — spec 2026-07-11) ───
export { createAgent } from "./create-agent.js";

// ─── Loop-stopped runs: summary on results/run rows + resume options ───
export type { LoopStopSummary, RunStopSummary, RunStopKind } from "./loop-stop-summary.js";
export type { ResumeRunOptions } from "./engine/loop-stop-resume.js";

// ─── Build validation (fail-fast config errors) ───
export {
  BuildValidationError,
  readProviderApiKey,
  providerApiKeyName,
  providerRequiresApiKey,
} from "./build-validation.js";
export type {
  AgentResult,
  AgentResultMetadata,
  AgentPersona,
  MemoryOptions,
  CostTrackingOptions,
  GuardrailsOptions,
  VerificationOptions,
  JudgmentBuilderOptions,
  JudgmentSites,
  ProviderName,
  StrategySynthesisFields,
  ToolsOptions,
  PromptsOptions,
  ObservabilityOptions,
  A2AOptions,
  GatewayOptions,
  GatewaySummary,
  GatewayHandle,
  AgentToolOptions,
} from "./builder.js";

export type { SchedulesApi, ScheduleRunRequest } from "./agent/schedules-facade.js";
export { toolBuilderToEntry } from "./builder/withers/tools.js";
export type { WithProviderOptions } from "./builder/withers/identity-surface.js";
export type { AdditionalRootInput, AdditionalRootIssue, AdditionalRootIssueReason } from "./builder/withers/additional-roots.js";
export { validateAdditionalRoots } from "./builder/withers/additional-roots.js";
export type { AgentOutcome, StrategySwitchRecord } from "./builder/agent-result.js";
export type { SkillsOptions, SkillsRunOption } from "./runtime-skills-layer.js";
export type { SkillRefinementResult } from "./agent/skill-refine.js";
export type { SkillRollbackResult, SkillControlError } from "./agent/skills-facade.js";
export type { LoadSkillOptions } from "./agent/skill-install.js";
export { MemoryNotEnabledError } from "./agent/memory-facade.js";
export type {
  AgentMemoryHandle,
  SemanticMemoryItem,
  ProceduralMemoryItem,
  EpisodicMemoryItem,
  SemanticMemoryPatch,
  ProceduralMemoryPatch,
  MemorySearchOptions,
  MemoryListOptions,
  MemoryProvenanceListOptions,
  EpisodicListOptions,
  MemoryFacadeError,
} from "./agent/memory-facade.js";
export type { ToolDisclosure, ResolvedDisclosure, DisclosureSource } from "./engine/tool-disclosure.js";

export type { ChannelsConfig } from "./channels-config.js";
export type { ChannelAgentFactory, ChannelAgentHandle } from "./agent/channel-router-resolver.js";
export { toChannelHandle, drainWithNarration } from "./agent/channel-ack-ports.js";
export type { StreamedTurn } from "./agent/channel-ack-ports.js";

// ─── Streaming ───
export type { AgentStreamEvent, StreamDensity } from "./stream-types.js";
export { AgentStream, AgentStreamCollectError } from "./agent-stream.js";
export { RunController } from "./run-controller.js";
export type { RunHandle, RunStatus, RunControllerLike, RunControlEvent, RunControlKind } from "./run-controller.js";
export type { ChildAgentInfo, ChildAgentHandle } from "./child-agents.js";
export type { SteeringReceipt, SteeringRejection } from "./engine/steering-queue.js";
export { MAX_STEERING_QUEUE, MAX_STEERING_CHARS } from "./engine/steering-queue.js";

// ─── Conversation to-do list (persist between chat turns) ───
export { snapshotToTodoSeed } from "./chat/todo-seed.js";
export type { TodoSeedItem, TodoSeedOption } from "./chat/todo-seed.js";

// ─── Deployment ───
export { createSigtermHandler, registerShutdownHandlers } from "./sigterm.js";

// ─── Trust receipt signing (Arc 1 Task 9, opt-in) ───
export { generateReceiptKeyPair, signReceipt, verifyReceipt } from "./receipt-signing.js";
/** Argument of `.withReceiptSigning()`. */
export type { ReceiptSigningOptions } from "./builder/types.js";
/** The receipt on `AgentResult.receipt` (what `signReceipt` / `verifyReceipt` take), and the argument of `.withContract()`. */
export type { TrustReceipt, TaskContract } from "@reactive-agents/core";

// ─── Agentic-UI kit: server endpoint helpers (Task 13) ───
export {
  createAgentEndpoint,
  createRunAttachEndpoint,
  createInteractionEndpoint,
  createApprovalEndpoint,
  createInboxEndpoint,
  type AgentEndpointOptions,
  type IdentityResolver,
} from "./server/endpoints.js";
export { DEFAULT_LIMITS, type EndpointLimits, type Window as LimitWindow } from "./server/guards.js";

// ─── Debrief ───
export {
  synthesizeDebrief,
  formatDebriefMarkdown,
  type AgentDebrief,
  type DebriefInput,
  type ToolCallStat,
} from "./debrief.js";

// ─── Context Ingestion ───
export { ingestDocuments } from "./context-ingestion.js";
export type { DocumentSpec } from "./context-ingestion.js";
export type { WithDocumentsOptions } from "./builder/withers/tools.js";
/** Fresh document store; pass one to several `.withDocuments(docs, { store })` calls to share documents. */
export { createDocumentStore } from "@reactive-agents/tools";
export { fetchDocument, isHttpUrl } from "./document-fetch.js";
export type { FetchedDocument, FetchFailure } from "./document-fetch.js";

// ─── Agent Config ───
export {
  AgentConfigSchema,
  ProviderNameSchema,
  agentConfigToJSON,
  agentConfigFromJSON,
  agentConfigToBuilder,
  type AgentConfig,
  type PersonaConfig,
} from "./agent-config.js";
export {
  compileBuilderToAgentConfig,
  type BuilderStateForSerialization,
} from "./builder/to-config.js";
export { PERSONA_RESPONSE_STYLES, type PersonaResponseStyle } from "./builder/persona.js";
export {
  agentConfigToBuilderCalls,
  type BuilderCall,
  type BuilderMethod,
} from "./builder/config-calls.js";
export { agentConfigToSource, type AgentConfigSourceOptions } from "./builder/config-source.js";
export { redactUrlSecrets, type UrlSecretRedaction, type RedactUrlSecretsOptions } from "./builder/url-secrets.js";
// ─── Portable agent file (Open Agent Spec) ───
export {
  agentConfigToAgentSpec,
  agentConfigFromAgentSpec,
  loadAgentFile,
  readAgentFileValue,
  AgentSpecAgentSchema,
  AgentSpecError,
  AgentFileReadError,
  AGENT_SPEC_VERSION,
  AGENT_SPEC_MAX_READ_VERSION,
  AGENT_SPEC_METADATA_KEY,
  AGENT_SPEC_METADATA_VERSION,
  type AgentSpecAgent,
  type AgentSpecImport,
  type AgentSpecExportOptions,
  type AgentSpecImportOptions,
  type AgentFileLoadOptions,
  type AgentSpecToolDeclaration,
} from "./agent-spec.js";
export {
  dropUntrustedTelemetry,
  telemetrySettingsLeavingMachine,
  type DropUntrustedTelemetryOptions,
  type DroppedTelemetry,
  type TelemetrySettingPath,
} from "./agent-file-telemetry.js";

// ─── Composition API ───
export { agentFn, pipe, parallel, race } from "./compose.js";
export type { AgentFn } from "./compose.js";

// ─── Chat / Session ───
export {
  AgentSession,
  ChatEngine,
  requiresTools,
  buildContextSummary,
  formatTaskContextForChat,
  buildChatSystemContext,
  type ChatMessage,
  type ChatReply,
  type ChatOptions,
  type SessionOptions,
  type ChatMode,
} from "./chat.js";
export type { ToolIntent } from "./builder/withers/capability-progress.js";
export type { ToolPosture } from "./chat/todo-seed.js";

// ─── Calibration Resolver ───
export {
  resolveModelCalibration,
  resolveModelCalibrationAsync,
  resolveModelCalibrationWithProvenance,
  type CalibrationSource,
  type CalibrationProvenance,
  type ResolvedModelCalibration,
  type ResolveModelCalibrationOptions,
  type ResolveModelCalibrationAsyncOptions,
} from "./calibration-resolver.js";
export type { CalibrationOptions } from "./builder/withers/calibration.js";

// ─── Capability Cost Registry (MOVE-2) ───
export {
  CapabilityRegistry,
  CapabilityRegistryLive,
  CapabilityNotFoundError,
  bootstrapEntries,
  type CapabilityEntry,
  type CapabilityAuditReport,
  type CostSignature,
  type LiftEvidence,
  type WardenOwner,
  type TierId,
} from "./capabilities/registry.js";

// ─── Harness Profile presets (MOVE-6) ───
export {
  HarnessProfile,
  type HarnessProfilePatch,
  type HarnessProfileName,
} from "./capabilities/profile.js";

/**
 * Thin harness preset for frontier-class models: turns off the harness's
 * default-on scaffolding switches so a capable model runs with the least
 * harness text. It does not turn on the resource meter; spread it into
 * `.withHarness()` and add what you want, e.g.
 * `.withHarness({ ...thinHarness(), resourceMeter: true })`. Pairs with
 * `HarnessProfile.lean()` for the capability layer.
 */
export { thinHarness } from "@reactive-agents/reasoning";

// ─── Durable RunStore substrate (Arc 1 Task 7: `rax ps` / `rax attach`) ───
// `RunStatus` is already exported above (run-controller's own in-memory
// running/paused/stopped/terminated/completed status) — alias the store's
// persisted lifecycle status as `RunStoreStatus` to avoid a name collision,
// mirroring the internal alias `run-controller.ts` already uses.
export {
  RunStoreLive,
  RunStoreService,
  defaultDurableRunsDir,
  type RunRecord,
  type RunStatus as RunStoreStatus,
} from "./services/run-store.js";
export { InMemoryRunStoreLive, makeInMemoryRunStore } from "./services/in-memory-run-store.js";
export {
  WORK_ITEM_STATUSES,
  WorkItemStatusSchema,
  WorkItemSchema,
  WorkItemTransitionSchema,
  ALLOWED_WORK_ITEM_TRANSITIONS,
  isValidWorkItemTransition,
  DECISION_GATE_KINDS,
  DecisionGateKindSchema,
  DECISION_GATE_STATUSES,
  DecisionGateStatusSchema,
  DecisionGateApprovalChoiceSchema,
  DecisionGateSchema,
  STIMULUS_OUTCOMES,
  StimulusOutcomeSchema,
  StimulusEvaluatedSchema,
  RunLedgerValidationError,
  WorkItemNotFoundError,
  WorkItemAlreadyExistsError,
  WorkItemVersionConflictError,
  WorkItemInvalidTransitionError,
  DecisionGateNotFoundError,
  DecisionGateConflictError,
} from "./services/run-ledger-facts.js";
export type {
  WorkItemStatus,
  WorkItem,
  WorkItemTransition,
  DecisionGateKind,
  DecisionGateStatus,
  DecisionGateApprovalChoice,
  DecisionGate,
  StimulusOutcome,
  StimulusEvaluated,
  RunLedgerFactEntity,
  DecisionGateConflictReason,
  CreateWorkItemInput,
  ListWorkItemsFilter,
  TransitionWorkItemInput,
  OpenDecisionGateInput,
  ListDecisionGatesFilter,
  AnswerDecisionGateInput,
  AnswerDecisionGateResult,
  RecordStimulusEvaluatedInput,
  ListStimulusEvaluationsFilter,
  RunLedgerFactsStore,
} from "./services/run-ledger-facts.js";
export { listDurableRuns } from "./engine/durable-resume.js";

// ─── Stimulus envelope, zero-token StimulusPipeline & WaitService (Train 4 Slice 3) ───
export {
  DEFAULT_MAX_STIMULUS_PAYLOAD_CHARS,
  STIMULUS_CONTENT_TYPES,
  StimulusContentTypeSchema,
  STIMULUS_OVERFLOW_POLICIES,
  StimulusOverflowPolicySchema,
  StimulusVouchedMetadataSchema,
  StimulusUntrustedPayloadSchema,
  StimulusEnvelopeSchema,
  StimulusEnvelopeError,
  computeStimulusStateHash,
  computeStimulusFenceNonce,
  sanitizeUntrustedStimulusText,
  createStimulusEnvelope,
  renderFencedStimulusPrompt,
} from "./stimulus-envelope.js";
export type {
  StimulusContentType,
  StimulusOverflowPolicy,
  StimulusVouchedMetadata,
  StimulusUntrustedPayload,
  StimulusEnvelope,
  StimulusEnvelopeErrorReason,
  CreateStimulusEnvelopeInput,
  CreateStimulusEnvelopeOptions,
  RenderFencedStimulusPromptOptions,
} from "./stimulus-envelope.js";
export {
  StimulusPipelineService,
  isWithinQuietHours,
  makeStimulusPipeline,
  StimulusPipelineLive,
} from "./services/stimulus-pipeline.js";
export type {
  StimulusDedupeConfig,
  StimulusDebounceConfig,
  StimulusEdgeTriggerConfig,
  StimulusPrecheckResult,
  StimulusPrecheckFn,
  StimulusQuietHoursConfig,
  StimulusCancelOnConfig,
  StimulusRuleConfig,
  DeferredStimulusEntry,
  StimulusEvaluationResult,
  StimulusPipeline,
} from "./services/stimulus-pipeline.js";
export { simulateTriggerRule } from "./services/stimulus-simulator.js";
export type {
  TriggerSimulationCounts,
  TriggerSimulationSample,
  TriggerSimulationBreakdownEntry,
  SimulateTriggerOptions,
  TriggerSimulationResult,
} from "./services/stimulus-simulator.js";
export {
  GatewayStimulusError,
  gatewayEventToStimulusEnvelope,
  gatewayEventToAgentMessage,
  makeGatewayStimulusBridge,
} from "./agent/gateway-stimulus-bridge.js";
export type {
  GatewayStimulusErrorReason,
  GatewayStimulusDispatchInput,
  GatewayStimulusResult,
  ProcessGatewayEventOptions,
  GatewayStimulusBridgeDeps,
  GatewayStimulusBridge,
} from "./agent/gateway-stimulus-bridge.js";
export {
  PROCESS_COMPLETED_EVENT_PREFIX,
  createWaitServiceExitCallback,
  makeRuntimeBackgroundProcessLayer,
} from "./background-process-layer.js";
export {
  DURABLE_WAIT_STATUSES,
  DurableWaitStatusSchema,
  DurableWaitSchema,
  WaitValidationError,
  WaitNotFoundError,
  WaitService,
  initDurableWaitSchema,
  makeDurableWaitStore,
  makeWaitService,
  WaitServiceLive,
} from "./services/wait-service.js";
export type {
  DurableWaitStatus,
  DurableWait,
  CreateDurableWaitInput,
  CreateOrGetDurableWaitResult,
  ListWaitsFilter,
  ResolveDurableWaitEventInput,
  DeliverEventResult,
  CancelWaitResult,
  DurableWaitStore,
  WaitOutcome,
  AwaitWaitInput,
  DeliverEventInput,
  WaitResult,
  WaitServiceApi,
} from "./services/wait-service.js";

// ─── Code-action approval rule (audit G6): the check the strategy applies ───
export {
  codeActionApprovalConflict,
  type CodeActionApprovalConflict,
  type CodeActionApprovalConflictInput,
} from "./approval-scope.js";

// ─── Goal supervisor (plan 2026-10-29 A1): consumed by Cortex's chat goals ───
export {
  evaluateGoal,
  pursueGoal,
  goalRunOf,
  type GoalRunOutcome,
  type GoalRunResultSlice,
  type GoalRunEventSlice,
  type PursueGoalOptions,
  type PursueGoalResult,
  type GoalSegmentResult,
  type GoalEvaluation,
  type GoalCheckOutcome,
  type EvaluateGoalOptions,
} from "./goal/index.js";

// ─── Provider Fallback Chain ───
export {
  withProviderFallback,
  LLMProviderFallbackExhaustedError,
  isFallbackEligibleError,
  isQuotaExhaustedError,
  findProviderFallbackExhaustedError,
  ProviderFallbackEntrySchema,
  type ProviderFallbackEntry,
  type ProviderFallbackTarget,
  type ProviderFallbackOptions,
  type ProviderFallbackTransition,
  type ProviderFallbackAttempt,
} from "@reactive-agents/llm-provider";
export type {
  FallbackBuilderConfig,
  FallbackBuilderPolicyOptions,
} from "./builder/withers/model-reliability.js";

// ─── Persistent Bot Mode: Wakeup Boundary, Lifecycle Hooks & Single-Hop bot:send (Train 4 Slice 4) ───
export {
  DEFAULT_MAX_WAKEUP_PAYLOAD_LENGTH,
  AGENT_MESSAGE_KINDS,
  AgentMessageKindSchema,
  AGENT_MESSAGE_TRUST_LEVELS,
  AgentMessageTrustSchema,
  AgentMessageSchema,
  WakeupBoundaryError,
  validateAgentMessage,
  translateAgentMessageToLLMMessage,
  isSafeWakeupLLMMessage,
} from "./services/wakeup-boundary.js";
export type {
  AgentMessageKind,
  AgentMessageTrust,
  AgentMessage,
  WakeupBoundaryErrorReason,
  WakeupBoundaryOptions,
  WakeupLLMMessage,
} from "./services/wakeup-boundary.js";

export {
  BotLifecycleHooks,
  makeBotLifecycleHooks,
  BotLifecycleHooksLive,
  evaluateBotWakeup,
  invokeOnEscalateHook,
  invokeOnQuotaExhaustedHook,
  createDecisionGateEscalationHook,
} from "./services/bot-lifecycle-hooks.js";
export type {
  HookReturn,
  PreWakeContext,
  PreWakeDecision,
  PreWakeHook,
  BotWakeupEvaluation,
  StuckReason,
  StuckContext,
  StuckOutcome,
  OnStuckHook,
  QuotaExhaustedContext,
  QuotaExhaustedOutcome,
  OnQuotaExhaustedHook,
  EscalationSource,
  EscalationContext,
  EscalationOutcome,
  OnEscalateHook,
  BotLifecycleHooksConfig,
  BotLifecycleHooksService,
  DecisionGateEscalationHookOptions,
} from "./services/bot-lifecycle-hooks.js";

export {
  MAX_BOT_SEND_HOPS,
  BOT_SEND_KINDS,
  BotSendKindSchema,
  BotSendRequestSchema,
  BotSendError,
  BotSendService,
  makeBotSendService,
  BotSendServiceLive,
} from "./services/bot-send.js";
export type {
  BotSendKind,
  BotSendRequest,
  BotSendErrorReason,
  BotSendWakePayload,
  BotSendDeliveryRecord,
  BotSendResult,
  BotSendServiceOptions,
  BotSendServiceShape,
} from "./services/bot-send.js";

export {
  BotRuntimeLive,
  createBotRuntimeLayer,
} from "./services/bot-runtime.js";
export type {
  BotRuntimeLayerOptions,
  BotRuntimeServices,
} from "./services/bot-runtime.js";

export {
  BOT_BLUEPRINT_IDS,
  BotBlueprintIdSchema,
  ScaffoldTriggerKindSchema,
  ScaffoldRunContextSchema,
  ScaffoldDeliveryTargetSchema,
  ScaffoldCatchUpModeSchema,
  ScaffoldEffortSchema,
  ScaffoldToolPostureSchema,
  buildBotScaffold,
  validateBotScaffoldReadiness,
} from "./services/bot-scaffold.js";
export type {
  BotBlueprintId,
  ScaffoldTriggerKind,
  ScaffoldRunContext,
  ScaffoldDeliveryTarget,
  ScaffoldCatchUpMode,
  ScaffoldEffort,
  ScaffoldToolPosture,
  BotScaffoldBotSpec,
  BotScaffoldTriggerSpec,
  BotScaffoldManifest,
  BuildBotScaffoldOverrides,
  AutomationReadinessIssue,
  AutomationReadinessReport,
} from "./services/bot-scaffold.js";

export { withQuotaExhaustedHook } from "./runtime-llm-fallback.js";

// ─── Persistent Bot Mode: Agent Tools (Train 4.2D) ───
export {
  WAIT_TOOL_NAME,
  ASK_OWNER_TOOL_NAME,
  BOT_SEND_TOOL_NAME,
  WAIT_TOOL_MODES,
  WaitToolModeSchema,
  WaitToolInputSchema,
  AskOwnerToolInputSchema,
  BotSendToolInputSchema,
  waitToolDefinition,
  askOwnerToolDefinition,
  botSendToolDefinition,
  createWaitTool,
  createAskOwnerTool,
  createBotSendTool,
  createBotTools,
} from "./services/bot-tools.js";
export type {
  WaitToolMode,
  WaitToolInput,
  AskOwnerToolInput,
  BotSendToolInput,
  WaitToolAwaitOutput,
  WaitToolRegisterOutput,
  WaitToolOutput,
  AskOwnerToolOutput,
  BotSendToolOutput,
  BotToolHandler,
  BotToolEntry,
  BotSendToolOptions,
  DecisionGateOpener,
  BotToolsDeps,
} from "./services/bot-tools.js";

// ─── Governed Delegation (Arc 3 Phase 2B, C5-safe pure foundation) ───
export {
  DelegationEgressPolicySchema,
  DelegationToolPolicySchema,
  DelegationBudgetSchema,
  DelegationBriefSchema,
  DelegationReportedStatusSchema,
  DelegationReportSchema,
  carveChildBudget,
  narrowDelegationPolicy,
  verifyChildDelegationReceipt,
} from "./builder/build-effect/governed-delegation.js";
export type {
  DelegationEgressPolicy,
  DelegationToolPolicy,
  DelegationBudget,
  BudgetDenialDimension,
  CarvedChildBudgetResult,
  DelegationBrief,
  DelegationReportedStatus,
  DelegationReport,
  DelegationReceiptMismatchCode,
  DelegationReceiptMismatch,
  DelegationReceiptVerification,
} from "./builder/build-effect/governed-delegation.js";

// ─── Orchestrator Fleet Teamwork (Track B, Slice B-1, #470) ───
export {
  DEFAULT_MAX_PARALLEL_LEGS,
  BotRoleSchema,
  FleetTeamPatternSchema,
  FleetDelegationVerbSchema,
  FleetPeerContractSchema,
  FleetTeamConfigSchema,
  FleetDelegationError,
  checkPolicyEscalation,
  executeGovernedDelegationPlan,
} from "./builder/build-effect/fleet-teamwork.js";
export type {
  BotRole,
  FleetTeamPattern,
  FleetDelegationVerb,
  FleetPeerContract,
  FleetTeamConfig,
  FleetDelegationErrorCode,
  PolicyEscalationCheckResult,
  FleetDelegationLegInput,
  FleetLegExecutionOutcome,
  FleetLegExecutor,
  FleetLegResult,
  FleetDelegationTotals,
  FleetDelegationPlanResult,
  FleetDelegationPlanInput,
} from "./builder/build-effect/fleet-teamwork.js";

// ─── Unified Scoped TrustGrants & Batched Approvals (Item 341, Wave A) ───
export {
  TrustGrantStore,
  TrustGrantStoreLive,
  makeTrustGrantStore,
  makeTrustGrantStoreLayer,
  makeNarrowedTrustGrantStore,
  TrustGrantError,
  TrustGrantSchema,
  TrustTargetSchema,
  validateTrustTarget,
  parseTrustTarget,
  computeMCPAnnotationsHash,
} from "@reactive-agents/core";
export type {
  TrustGrant,
  TrustGrantId,
  TrustGrantInput,
  TrustGrantFilter,
  TrustGrantStoreService,
  TrustTarget,
  TrustScope,
  MCPTrustMode,
  PauseReasonKind,
  TrustGrantReceiptSummary,
  TrustGrantApprovalPayload,
  PendingApprovalBatch,
  PendingApprovalItem,
} from "@reactive-agents/core";
export type { ApproveRunOptions } from "./agent/durable-facade.js";
export {
  narrowChildToolPolicy,
  narrowChildTrustGrantStore,
  shouldAutoEnableDynamicSubAgents,
} from "./builder/build-effect/sub-agent-trust-narrowing.js";
export { trustGrantReceiptSummaryOf } from "./engine/finalize/trust-grant-receipt.js";

// ─── Durable ChatSession, C1 SessionEntryStore & GH #611 Grounded IDs (Wave 2: Item 349) ───
export {
  initSessionEntrySchema,
  makeSessionEntryStore,
  cloneForkedChain,
  rebuildSessionHeads,
} from "./services/session-entry-store.js";
export type { SessionEntryStore } from "./services/session-entry-store.js";
export { makeInMemorySessionEntryStore } from "./services/in-memory-session-entry-store.js";
export {
  ChatSession,
  createDurableChatSession,
  SessionStateConflictError,
  isContinueMessage,
} from "./chat/durable-chat-session.js";
export type {
  ChatSessionTurnToolCall,
  SessionSnapshotPatch,
  ChatSessionSendOptions,
  ChatSessionExecutorContext,
  ChatSessionExecutionResult,
  ChatSessionTurnExecutor,
  ChatSessionOptions,
  ChatSessionTurnResult,
  ChatSessionResumeOptions,
  ChatSessionResumeResult,
  ChatSessionCompactOptions,
} from "./chat/durable-chat-session.js";
export {
  SESSION_MESSAGES_CONTEXT_KEY,
  resolveTaskInputForRun,
  withSessionMessagesMetadata,
  readSessionMessages,
  makeScopedSqliteSessionEntryStore,
  createAgentChatSession,
} from "./agent/session-run-options.js";
export type {
  SessionMessagesOption,
  ResolvedRunTaskInput,
  ChatSessionHostAgent,
  AgentChatSessionOptions,
} from "./agent/session-run-options.js";
export {
  groundedIdsFromRunResult,
  directAssistantTurn,
} from "./chat/history-hygiene.js";
export type { GroundedIdsRunInput } from "./chat/history-hygiene.js";

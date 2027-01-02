/**
 * @reactive-agents/ui-core — headless core for agent UI bindings.
 * Effect-free and dependency-free by design: this package runs in browsers.
 */
export * from "./protocol/events.js";
export * from "./parse-partial.js";
export { connectRunStream, type ConnectOptions, type FetchLike } from "./stream/connect.js";
export {
  initialRunState,
  reduceRunState,
  type RunState,
  type ReduceOptions,
} from "./state/run-machine.js";
export { runCost, runSteps, type StepEntry } from "./state/run-observe.js";
export { createRunDriver, type RunDriver } from "./state/run-driver.js";
export {
  initialTurnTrace,
  foldTurnTrace,
  finishTurnTrace,
  visibleThoughts,
  visibleIterations,
  mergeThoughtText,
  type TurnTraceState,
  type TurnTrace,
  type TraceToolCall,
  type PersistedSubAgent,
  type PersistedReasoningStep,
  type VisibleIteration,
  type TurnContext,
} from "./state/turn-trace.js";
export {
  turnOutcomeOf,
  splitUnfinished,
  interruptionCause,
  causeLineOf,
  USER_STOP_CRITERION,
  isUserStopKind,
  isUserStopResult,
  userInterruptOf,
  type UserInterrupt,
  type TurnEnding,
  type TurnOutcome,
  type TurnDeliverable,
  type RunCompletionLike,
  type InterruptedBy,
} from "./state/turn-outcome.js";
export { initialModelWait, foldModelWait, modelWaitLabel, type ModelWaitState } from "./state/model-wait.js";
export { statusOfTurn, statusOfRun, statusOfSubAgent, type StatusTone, type StatusView } from "./state/status.js";
export {
  formatCost,
  formatTokens,
  formatRelativeTime,
  formatClockTime,
  type TimeFormatOptions,
} from "./state/format.js";
export {
  EMPTY_COST_TOTAL,
  llmCallCostOf,
  addCallCost,
  foldRunCost,
  finalRunCostOf,
  formatCostTotal,
  partialCostNote,
  type CostTotal,
} from "./state/cost-total.js";
export {
  isLocalPrice,
  isFreePrice,
  formatPerMillion,
  formatModelPrice,
  modelPriceDetail,
  priceSourceLabel,
  compareByPrice,
  type ModelPrice,
  type ModelPriceSource,
  type ModelPriceTier,
} from "./state/model-price.js";
export {
  buildTurnSteps,
  turnStepsOf,
  persistedTurnStepsOf,
  summarizeTurn,
  failureReason,
  shortToolName,
  type TurnStep,
  type StepAction,
  type StepFailure,
  type StepCall,
  type StepIterationText,
  type TurnSummary,
} from "./state/turn-steps.js";
export {
  reactLoopOf,
  reactLoopChip,
  compactArgs,
  type ReactLoop,
  type ReactLoopInput,
  type LoopRow,
  type LoopAction,
  type LoopStepInput,
  type LoopCallInput,
} from "./state/react-loop.js";
export { clipToolResultText, parseShellResultText, type ShellResultParts } from "./state/shell-result.js";
export {
  buildTurnTranscript,
  turnTranscriptOf,
  persistedTurnTranscriptOf,
  type TranscriptSegment,
  type TranscriptProse,
  type TranscriptTools,
  type TranscriptAnswer,
  type TranscriptEnding,
  type TranscriptThinking,
} from "./state/turn-transcript.js";
export {
  foldStructured,
  fieldRowsOf,
  hasFieldRows,
  pointerLabel,
  obtainedOf,
  MAX_FIELD_ROWS,
  type TurnStructured,
  type FieldRow,
  type FieldKind,
  type ObtainedView,
} from "./state/structured-output.js";
export {
  SCHEMA_FIELD_TYPES,
  fieldsToJsonSchema,
  jsonSchemaToFields,
  type SchemaField,
  type SchemaFieldType,
  type ParsedSchemaFields,
} from "./state/schema-fields.js";
export { continuationsOf, continuationChainOf, type LineageRun } from "./state/run-lineage.js";
export { foldSubAgentActivity,type SubAgentTrace, type SubAgentBlock, type SubAgentFolder } from "./state/sub-agent-fold.js";
export { toolBadgesOf, type ToolBadge, type ToolBadges, type ToolBadgeTone } from "./state/tool-badges.js";
export {
  nextStepId,
  addStep,
  removeStep,
  moveStep,
  setStepTitle,
  setStepTool,
  planEdited,
  stepStatusLabel,
  planProgressLine,
  type PlanDraftStep,
} from "./state/plan-edit.js";
export {
  FLOOR_REQUIREMENT_ID,
  isImplicitRequirement,
  goalSummaryOf,
  findSubAgentGroup,
  type GoalStatus,
  type GoalSummary,
} from "./state/goal-checks.js";
export {
  subAgentCardOf,
  subAgentRollup,
  argHint,
  type SubAgentCard,
  type SubAgentCardInput,
  type SubAgentCardState,
  type SubAgentRollup,
} from "./state/sub-agent-card.js";
export { turnStrategiesOf, type StrategySource, type TurnStrategies } from "./state/turn-strategy.js";
export { formatTurnDuration } from "./state/turn-duration.js";
export {
  STRATEGY_RANK_CONFIG,
  STRATEGY_RANK_LOOP,
  STRATEGY_RANK_STEP,
  initialRunStrategy,
  strategyClaimsOf,
  foldRunStrategy,
  runStrategyOf,
  runStrategyOfEvents,
  type StrategyRank,
  type StrategyClaim,
  type StrategyClaims,
  type RunStrategyState,
  type RunStrategy,
} from "./state/run-strategy.js";
export { splitReasoning, type ReasoningSplit } from "./state/reasoning-split.js";
export {
  STRATEGY_PHASES,
  strategySpecOf,
  strategyPhasesOf,
  strategyStepOf,
  strategyStepFromWire,
  phaseIdOf,
  totNodeOfWire,
  totNodeOfThought,
  initialStrategyRun,
  foldStrategyRun,
  endStrategyRun,
  strategyStatusOf,
  totTreeOf,
  totForestOf,
  totHasEdges,
  attemptsOf,
  type TotTreeNode,
  type CodeVerify,
  type StrategyPhaseDef,
  type StrategySpec,
  type StrategyStep,
  type StrategyStepDetail,
  type StrategyRow,
  type StrategyRowStatus,
  type StrategyRunState,
  type StrategyRunHolder,
  type StrategyAttempt,
  type TotNode,
  type TotLevel,
} from "./state/strategy-phases.js";
export {
  adaptiveChoiceOf,
  adaptiveChoiceLine,
  planProgressOf,
  planSummaryOf,
  quietRunLine,
  DIRECT_SETTLED,
  type AdaptiveChoice,
  type AdaptiveHow,
  type PlanProgress,
} from "./state/strategy-summary.js";
export {
  planStepsOf,
  planStepBadgesOf,
  planStepEventLine,
  planStepPayloadOf,
  strategyChoicePayloadOf,
  type PlanStepEvent,
  type PlanStepEventKind,
  type PlanStepPayload,
  type PlanStepView,
  type StrategyChoicePayload,
} from "./state/strategy-plan-history.js";
export {
  DEFAULT_STRATEGY_RUN_CAPS,
  strategyRunForStorage,
  strategyRunFromStorage,
  type StrategyRunCaps,
} from "./state/strategy-run-persist.js";
export {
  CHECKLIST_ROWS_STORED,
  CHECKLIST_UNRESOLVED_GUARD,
  checklistFromCompletion,
  checklistReconciliationOf,
  checklistUnresolvedLine,
  checklistUnresolvedOfGuard,
  closureKindOf,
  closureLabel,
  closuresById,
  unresolvedById,
  unresolvedReasonLabel,
  type ChecklistClosure,
  type ChecklistClosureKind,
  type ChecklistReconciliationView,
  type ChecklistUnresolvedRow,
} from "./state/checklist-reconciliation.js";
export {
  STRATEGY_ACCEPTED_AUTHORITY,
  UNREAD_RESULTS_ACTOR,
  runNotesFromStorage,
  runNotesOf,
  runNotesWorthShowing,
  terminalAuthorityOf,
  terminalAuthorityView,
  unreadResultsNoteOf,
  unreadResultsText,
  type RunNotes,
  type RunNotesSource,
  type TerminalAuthorityView,
  type UnreadResultsNote,
  type UnreadResultsOutcome,
} from "./state/run-notes.js";
export {
  approvalGateOf,
  strategyApprovalConflictOf,
  strategyConflictLineOf,
  type ApprovalGate,
  type ConflictResolution,
  type StrategyApprovalConflict,
  type StrategyApprovalInput,
} from "./state/strategy-conflict.js";
export {
  SAFETY_EVENT_TAGS,
  safetyBodyOf,
  safetyEntriesOf,
  safetySummaryOf,
  safetyPlaceLabel,
  safetyPlaceOfPhase,
  verdictReadingOf,
  type VerdictReading,
  type SafetyKind,
  type SafetyTone,
  type SafetyPhase,
  type SafetyPlace,
  type SafetyEntry,
  type SafetyEventLike,
  type SafetyLoopMark,
  type SafetySummary,
} from "./state/safety-entries.js";
export {
  splitTokens,
  charsToTokens,
  estimateTokens,
  contextLevel,
  summarizeUsage,
  type ContextLevel,
  type TokenSplit,
  type CallUsage,
  type TurnUsage,
} from "./state/token-usage.js";
export {
  throughputOf,
  throughputOfCalls,
  liveTokensPerSecond,
  formatTokensPerSecond,
  formatFirstToken,
  medianOf,
  MIN_LIVE_RATE_MS,
  type ThroughputSample,
  type Throughput,
} from "./state/throughput.js";
export {
  RECEIPT_FOOTNOTE,
  isMetaToolName,
  isMetaToolOnlyRun,
  receiptViewOf,
  answerFlagOf,
  isCleanToolBackedReceipt,
  type AnswerFlagKind,
  type AnswerFlagView,
  type ReceiptSignatureState,
  type ReceiptTone,
  type ReceiptRow,
  type ReceiptVerdictView,
  type ReceiptToolsView,
  type ReceiptDeliverableView,
  type ReceiptInterventionView,
  type ReceiptEffectView,
  type ReceiptSignatureView,
  type ReceiptPresentView,
  type ReceiptAbsentView,
  type ReceiptView,
  type ReceiptViewOptions,
} from "./state/receipt-view.js";
export {
  foldToolSurface,
  type ToolSurfaceEventLike,
  type ToolSurfaceRow,
  type ToolSurfaceStatus,
  type ToolSurfaceView,
} from "./state/tool-surface-view.js";
export {
  JUDGMENT_EVENT_TAGS,
  LOW_JUDGMENT_CONFIDENCE,
  foldApprovalJudgments,
  foldJudgments,
  judgmentBadgeOf,
  type ApprovalJudgmentDecision,
  type ApprovalJudgmentRow,
  type ApprovalJudgmentTier,
  type JudgmentRowKind,
  type JudgmentQuestionKind,
  type JudgmentRow,
  type JudgmentLedger,
  type JudgmentEventLike,
  type JudgmentBadge,
} from "./state/judgment-ledger.js";
export {
  skillActivationVia,
  skillViaLabel,
  runSkillsOf,
  runSkillsRecordOf,
  skillActivationOf,
  foldRunSkills,
  type SkillActivationVia,
  type SkillActivationLike,
  type RunSkillsRecordLike,
  type SkillActivationView,
  type RunSkillsView,
} from "./state/skill-activations.js";
export {
  MAX_RECALLED_MEMORIES,
  memoryRecalledOf,
  foldRecalledMemories,
  type RecalledItemLike,
  type MemoryRecalledLike,
  type RecalledMemoryView,
} from "./state/recalled-memories.js";
export {
  SKILL_CONFIDENCE_TIERS,
  SKILL_LIFECYCLE_TAGS,
  skillConfidenceLabel,
  skillLineDiff,
  skillDiffStats,
  skillLifecycleEntryOf,
  type SkillConfidenceTier,
  type SkillDiffLine,
  type SkillLifecycleEventLike,
  type SkillLifecycleKind,
  type SkillLifecycleEntry,
} from "./state/skill-evolution.js";
export { type UiNode, isUiNode, uiTreeSchema, reconcileUiTree } from "./render/tree.js";
export { type InboxRun, fetchInbox } from "./inbox/controller.js";
export {
  type InteractionResult,
  respondToInteraction,
  decideApproval,
} from "./interaction/controller.js";
export {
  DELIVERABLE_CONTENT_CAP,
  baseNameOf,
  deliverableFileName,
  deliverableText,
  deliverablesOf,
  mediaTypeOfPath,
  type DeclaredDeliverableLike,
  type DeliverableCallLike,
  type DeliverableInputs,
  type DeliverableItem,
  type DeliverableKind,
} from "./state/deliverables.js";
export { calloutKindOf, outlineOf, slugOf, type CalloutKind, type OutlineEntry } from "./state/answer-outline.js";
export {
  ATTACHMENT_CAPS,
  AUDIO_MIME_TYPES,
  IMAGE_MIME_TYPES,
  TEXT_EXTENSIONS,
  classifyAttachment,
  cutToBytes,
  fileContextBlock,
  formatBytes,
  gateAttachmentKind,
  modalityMessage,
  type AttachmentCandidate,
  type AttachmentClass,
  type AttachmentGate,
  type AttachmentKind,
  type AttachmentMeta,
  type InputCapabilitiesLike,
} from "./state/attachments.js";
export { rankPaths, scorePath, type PathMatch } from "./state/path-match.js";
export { deliverableCallsOf, type ToolCallEventLike } from "./state/deliverables.js";

// Durable-run control: stop wording, resume offers and rules, pending Pause / Stop / Terminate state, control events.
export * from "./state/run-stop.js";
export { iterationsLabel, type IterationCount } from "./state/iteration-count.js";
export {
  createSteer,
  parseSteeringReceipt,
  type SteerAdapter,
  type SteerOptions,
  type SteeringReceipt,
  type SteeringRejection,
} from "./state/steering.js";
export * from "./state/resume-offer.js";
export * from "./state/resume-rules.js";
export * from "./state/run-control-state.js";
export * from "./state/run-control-events.js";
export * from "./state/run-controls.js";

// UI primitives: list windowing math, tooltip placement and open rules, the toast queue.
export * from "./state/virtual-window.js";
export * from "./state/tooltip-placement.js";
export * from "./state/toast-queue.js";
export * from "./state/composer-notice.js";

// Composer: slash command registry and parser, key rules, menu rows, mention trigger, queue and draft rules, `createComposer`.
export * from "./composer/slash-commands.js";
export * from "./composer/composer-keys.js";
export * from "./composer/slash-menu.js";
export * from "./composer/mention-trigger.js";
export * from "./composer/queue.js";
export * from "./composer/draft.js";
export * from "./composer/create-composer.js";

// Cards: approval and question card rules, structured questions, list editing.
export * from "./cards/approval-card.js";
export * from "./cards/trust-approval.js";
export * from "./cards/question-card.js";
export * from "./cards/structured-questions.js";
export * from "./cards/list-edit.js";

// Voice: speech engines, dictation / read-aloud controllers, voice-mode reducer.
export * from "./voice/index.js";

// Context window: attribution, timeline, findings, chart geometry, pressure gauge reading.
export * from "./context/context-attribution.js";
export * from "./context/context-chart.js";
export * from "./context/context-pressure.js";

// Markdown policy: allowed tags and attributes, link rules, display-math split (no parser, no sanitiser).
export * from "./markdown/markdown-policy.js";

// Drop-in block support shared by every binding's components: label defaults, icon registry,
// context series colours, the DOM tooltip and the markdown pipeline (parser and sanitiser are injected).
export * from "./blocks/labels.js";
export * from "./blocks/icons.js";
export * from "./blocks/context-series.js";
export * from "./blocks/tooltip-dom.js";
export * from "./blocks/markdown-dom.js";

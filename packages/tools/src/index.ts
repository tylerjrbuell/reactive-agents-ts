// ─── Types ───
export type {
  ToolParameter,
  ToolDefinition,
  ShellCommandPolicy,
  ToolPreflight,
  ToolInput,
  ToolOutput,
  MCPServer,
  MCPToolSchema,
  MCPRequest,
  MCPResponse,
  FunctionCallingTool,
  ResultCompressionConfig,
} from "./types.js";

export {
  ToolParameterSchema,
  ToolDefinitionSchema,
  ToolInputSchema,
  ToolOutputSchema,
  MCPServerSchema,
  MCPRequestSchema,
  MCPResponseSchema,
  FunctionCallingToolSchema,
} from "./types.js";

export { ToolFailureKindSchema, failureKindOf, withFailureKind, type ToolFailureKind } from "./tool-failure.js";

export { preflightToolCall } from "./preflight.js";

// ─── Errors ───
export {
  ToolNotFoundError,
  ToolExecutionError,
  ToolDefinitionError,
  ToolTimeoutError,
  ToolOutputValidationError,
  ToolValidationError,
  MCPConnectionError,
  type MCPConnectionFailureReason,
  ToolAuthorizationError,
  type ToolAuthorizationDenialReason,
  toToolError,
} from "./errors.js";

// ─── Services ───
export { ToolService, ToolServiceLive } from "./tool-service.js";

// ─── Registry ───
export { makeToolRegistry } from "./registry/tool-registry.js";
export type { RegisteredTool } from "./registry/tool-registry.js";
/**
 * Separator/case-variant tool-name resolution (`umami_get_website_stats` →
 * `umami/get_website_stats`, `web_search` → `web-search`; ambiguous →
 * `undefined`). ToolService.execute uses it; the kernel can reuse it.
 * `tokenizeToolName` is the one tool-name word splitter; import it rather
 * than re-implementing it.
 */
export {
  resolveToolName,
  tokenizeToolName,
  toolNameCorrectionNote,
} from "./registry/resolve-tool-name.js";

// ─── MCP Client ───
export {
  makeMCPClient,
  cleanupMcpTransport,
  buildMcpSubprocessEnv,
  validateAuthEndpointIsHttps,
} from "./mcp/mcp-client.js";
export {
  classifyMCPToolMutation,
  isReadOnlyMCPTool,
  isReadOnlyMCPToolName,
  resolveEffectiveMCPTrustMode,
  mcpToolAnnotationsHash,
  mcpToolDefinitionsHash,
  pickMCPToolAnnotations,
  toMCPToolSchemaEntry,
  type MCPToolAnnotations,
  type MCPReadOnlyDeclaration,
  type MCPToolDefinitionHashInput,
  type MCPTrustModeResolutionOptions,
  type ReadOnlyMCPToolInput,
} from "./mcp/read-only-classification.js";

// ─── Typed tool-result content (Plan 9 Phase 4 stage E) ───
export { toolContent, isToolContent, type ToolContent } from "./tool-content.js";

// ─── MCP Client OAuth (Task 2, 2026-09-17) ───
export type {
  MCPAuthConfig,
  MCPTokenStore,
  StoredMcpCredentials,
  McpLoginMetadata,
  OAuthDiscoveryState,
} from "./mcp/auth/types.js";
// Interactive sign-in API (2026-11-20): one flow for `rax mcp login`, Cortex and builders.
export {
  mcpLogin,
  mcpAuthStatus,
  mcpLogout,
  listMcpLogins,
  McpLoginError,
  McpAuthStoreError,
  type McpAuthStoreOptions,
  type McpLoginOptions,
  type McpLoginResult,
  type McpAuthStatus,
  type McpLoginSummary,
  type McpLogoutOptions,
  type McpLogoutResult,
  type McpRevocation,
} from "./mcp/auth/login.js";
export {
  canonicalResourceKey,
  createMemoryTokenStore,
  createFileTokenStore,
  DEFAULT_MCP_AUTH_DIR,
  MCP_AUTH_DIR_ENV,
  resolveMcpAuthDir,
} from "./mcp/auth/token-store.js";
// Provider construction (Task 3/4/5) + the CVE-2025-6514-hardened browser
// opener (Task 4) — surfaced here so `apps/cli`'s `rax mcp login|logout`
// (Task 6) can build/drive the exact same provider `mcp-client.ts`'s
// `connect()` uses, instead of re-deriving auth-provider construction.
export { createAuthProvider } from "./mcp/auth/create-provider.js";
export { openBrowser } from "./mcp/auth/open-browser.js";
export {
  hasRedactor,
  isHttpsOrLoopback,
  type HardenedProviderExtras,
} from "./mcp/auth/hardened-provider.js";
// Tagged refusals an MCP OAuth connect/login can carry in its `cause` chain.
export { McpIssuerMismatchError } from "./mcp/auth/issuer-binding.js";
export { McpAuthFetchRefusedError } from "./mcp/auth/guarded-fetch.js";

// ─── MCP Toolkit Registry (2026-09-19) ───
// Resolves a public catalog entry name (Docker Hub's `mcp/*` first) into a
// connect-ready MCP server config, gated by a digest-keyed local approval
// store. See wiki/Architecture/Design-Specs/2026-09-19-mcp-toolkit-scaffolding.md.
export {
  MCPVolumeMountSchema,
  MCPToolkitRequestSchema,
  MCPMissingEnvVarError,
  MCPApprovalRequiredError,
  MCPDigestMismatchError,
  MCPRegistryFetchError,
  MCPApprovalStore,
  MCPApprovalStoreError,
  MCPApprovalStoreLive,
  makeFileApprovalStore,
  buildApprovalKey,
  DEFAULT_MCP_APPROVALS_PATH,
  resolveMcpApprovalsPath,
  approveMcpImage,
  isMcpImageApproved,
  DockerHubHttp,
  DockerHubHttpLive,
  DockerHubMCPRegistry,
  resolveDockerHubToolkitRequest,
  defaultRegistries,
} from "./mcp/registry/index.js";
export type {
  MCPVolumeMount,
  MCPToolkitRequest,
  MCPRegistryServerConfig,
  MCPRegistry,
  MCPApprovalRecord,
  DockerHubRepositoryResponse,
  DockerHubMCPRegistryOptions,
} from "./mcp/registry/index.js";

// ─── Scratchpad & canonical run-scoped spillover (#47, Wave C-1) ───
export {
  RUN_SPILL_ROOT_DIR,
  RUN_SPILL_RUNS_DIR,
  RUN_SPILL_OBS_DIR,
  DEFAULT_SCRATCHPAD_SPILL_THRESHOLD_BYTES,
  DEFAULT_SINGLE_ENTRY_SPILL_THRESHOLD_BYTES,
  defaultSpillBaseDir,
  isSafeSpillSegment,
  runSpillRelativePath,
  resolveRunSpillDir,
  resolveRunSpillPath,
  writeRunSpillFile,
  setScratchpadBounded,
  resolveScratchpadValue,
  resolveScratchpadValueFrom,
  looksLikeSpillMarker,
} from "./scratchpad-spill.js";
export type {
  RunSpillWriteResult,
  WriteRunSpillFileOptions,
  ScratchpadWriteResult,
  SpilledScratchpadEntry,
} from "./scratchpad-spill.js";

// ─── Function Calling ───
export {
  adaptFunction,
  toFunctionCallingTool,
} from "./function-calling/function-adapter.js";
export {
  toParameterJsonSchema,
  FILE_CONTENT_JSON_TYPES,
  FILE_CONTENT_ANY_OF,
  type FileContentBranch,
  type ParameterJsonSchema,
} from "./function-calling/parameter-json-schema.js";
/** MCP `inputSchema` (JSON Schema) to `ToolParameter[]`: the one converter, schema kept verbatim per parameter. */
export { mcpInputSchemaToParameters } from "./mcp/input-schema-parameters.js";

// ─── Execution ───
export { makeSandbox } from "./execution/sandbox.js";
export {
  makeDockerSandbox,
  buildSandboxImage,
  DEFAULT_DOCKER_CONFIG,
  RUNNER_IMAGES,
  SANDBOX_IMAGES,
  getSeccompProfilePath,
} from "./execution/docker-sandbox.js";
export {
  BackgroundProcessService,
  BackgroundProcessServiceLive,
  makeBackgroundProcessService,
  DEFAULT_MAX_BUFFER_LINES,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_MAX_RETAINED_PROCESSES,
} from "./execution/background-process-service.js";
export type {
  BackgroundProcessState,
  BackgroundProcessExitCallback,
  StartBackgroundProcessRequest,
  BackgroundProcessStartResult,
  BackgroundProcessSnapshot,
  BackgroundProcessOutput,
  StopBackgroundProcessResult,
  BackgroundProcessServiceApi,
  BackgroundProcessServiceOptions,
} from "./execution/background-process-service.js";
export {
  createManageProcessesTool,
  createManageProcessesHandler,
  makeManageProcessesHandlerFromService,
  parseManageProcessesArgs,
  MANAGE_PROCESSES_TOOL_NAME,
  MANAGE_PROCESSES_ACTIONS,
} from "./skills/manage-processes.js";
export type {
  ManageProcessesAction,
  ManageProcessesArgs,
  ManageProcessesBackend,
} from "./skills/manage-processes.js";
export {
  BACKGROUND_SHELL_MESSAGE,
  startBackgroundShell,
} from "./skills/shell-background.js";
export type {
  ShellBackgroundConfig,
  BackgroundShellStartResponse,
} from "./skills/shell-background.js";
export type {
  DockerSandboxConfig,
  DockerSandbox,
  DockerExecResult,
  RunnerLanguage,
} from "./execution/docker-sandbox.js";

// ─── Validation ───
export { normalizeToolArguments, validateToolInput } from "./validation/input-validator.js";

// ─── Artifact truth (Wave C / C2) ───
export {
  resolveProduces,
  extractArtifactFacts,
  type ProducesKind,
  type ArtifactFact,
} from "./artifacts/artifact-contract.js";

// ─── Skills ───
export {
  builtinTools,
  BUILTIN_TOOL_NAMES,
  BUILTIN_TOOLSET_ALIASES,
  isBuiltinToolsetAlias,
  type BuiltinToolsetAlias,
  resolveBuiltinNames,
  resolveBuiltinSelection,
  type BuiltinSelection,
  type BuiltinNameDeprecation,
  metaToolDefinitions,
  ragMemoryStore,
  createDocumentStore,
  defaultDocumentStore,
  currentDocumentStore,
  currentRunToolStores,
  currentScratchpadStore,
  currentCheckpointStore,
  currentDiscoveredToolsStore,
  type RunToolStores,
} from "./skills/builtin.js";
export {
  webSearchTool,
  webSearchHandler,
  makeWebSearchHandler,
  WEB_SEARCH_PROVIDERS,
  type WebSearchConfig,
  type WebSearchKeyedProvider,
  type WebSearchHandlerResult,
  type WebSearchProvider,
  type WebSearchResultRow,
} from "./skills/web-search.js";
export {
  fileReadTool,
  fileReadHandler,
  fileWriteTool,
  fileWriteHandler,
  fileEditTool,
  fileEditHandler,
  listDirectoryTool,
  listDirectoryHandler,
  withFileRoot,
  getFileRoot,
} from "./skills/file-operations.js";
export { currentFileRoot, withSecretPathAccess, isSecretPath } from "./skills/file-root.js";
// Additional roots beside the file root, each read-only or read-write.
export {
  withAdditionalRoots,
  getAdditionalRoots,
  normalizeRoots,
  ADDITIONAL_ROOTS_HINT,
  type AllowedRoot,
  type RootAccess,
} from "./skills/path-policy.js";
// Run slots (fileRootSlot, documentStoreSlot, runToolStoresSlot, ...) are
// internal: `@reactive-agents/tools/internal/run-slots`.
export { httpGetTool, httpGetHandler, type HttpGetConfig } from "./skills/http-client.js";
export { grepTool, grepHandler } from "./skills/grep.js";
// Pure result renderer (shared by reasoning ContextManager consumers).
export {
  renderValue,
  describeShape,
  asArray,
  NOISE_KEY,
  isNoiseKey,
  SALIENT_FIELDS,
  type ResultFormat,
} from "./skills/render-result.js";
export {
  codeExecuteTool,
  codeExecuteToolFor,
  codeExecuteHandler,
  type CodeExecuteConfig,
} from "./skills/code-execution.js";
export {
  dockerExecuteTool,
  dockerExecuteToolFor,
  makeDockerExecuteHandler,
} from "./skills/docker-execution.js";
export {
  shellExecuteTool,
  shellExecuteToolFor,
  type ShellToolSurface,
} from "./skills/shell-execute-definition.js";
export {
  BUILTIN_SHELL_PRESETS,
  DEPRECATED_CLI_TOOLS,
  REMOVED_BUILTIN_NAMES,
  scopedShellConfig,
  scopedShellToolFor,
  scopedShellTool,
  readOnlyShellConfig,
  readOnlyShellToolFor,
  createReadOnlyShellTool,
  type ScopedShellTool,
} from "./skills/scoped-shell.js";
export {
  FORBIDDEN_SHELL_ENV_KEYS,
  isAllowedShellEnvKey,
  sanitizeShellEnv,
  type ShellRunConfig,
} from "./skills/shell-run-config.js";
export {
  GIT_READ_ONLY_SUBCOMMANDS,
  GH_READ_ONLY_COMMANDS,
  readOnlyGitDenial,
  type ShellGitReadOnlyConfig,
} from "./skills/shell-git-readonly.js";
// Command-level approval rules: which shell commands need a human's approval.
export {
  SHELL_TOOL_NAMES,
  isShellToolName,
  commandMatchesRules,
  shellCallMatchesCommandRules,
} from "./skills/shell-command-rules.js";
// Per-command effect classifier: deterministic, fail-closed, zero model tokens.
export {
  /**
   * Classify a shell command line as `read`, `write`, `destructive` or `unknown`
   * (worst effect across segments; anything unproven is not `read`/`write`).
   */
  classifyShellCommand,
  type ShellCommandClassification,
  type ShellCommandEffectGrants,
} from "./skills/shell-command-effect.js";
export {
  shellExecuteHandler,
  DEFAULT_BLOCKED_PATTERNS,
  DEFAULT_BLOCKED_RULES,
  isCommandAllowed,
  isCommandBlocked,
  findBlockedReason,
  findDisallowedCommand,
  sanitizeCommand,
  type BlockedCommandRule,
  type ShellExecuteConfig,
  type ShellAuditEntry,
} from "./skills/shell-execution.js";
// Shell command catalog: the default allow-list, opt-in commands and the
// capability-group table, for apps that build shell-permission UIs.
export {
  DEFAULT_ALLOWED_COMMANDS,
  OPT_IN_COMMANDS,
  COMMAND_CAPABILITY_MAP,
  resolveCommandAccess,
  type ShellCommandAccessConfig,
} from "./skills/shell-command-catalog.js";
// PATH availability of the allowed commands (cached, no spawn, no model).
export {
  isCommandOnPath,
  shellCommandAvailability,
  clearCommandAvailabilityCache,
  type ShellCommandAvailability,
} from "./skills/shell-command-availability.js";

export {
  scratchpadWriteTool,
  scratchpadReadTool,
  makeScratchpadStore,
  makeScratchpadWriteHandler,
  makeScratchpadReadHandler,
} from "./skills/scratchpad.js";
export {
  healEnumArg,
  healParamNames,
  closestValid,
  type HealedValue,
  type HealedParams,
} from "./skills/arg-healing.js";

// ─── Caching ───
export {
  ToolApprovalGate,
  consumePreApprovedToolCall,
  definitionRequiresApproval,
  evaluateToolApprovalGate,
  withPreApprovedToolCall,
  type ToolApprovalRequest,
  type ToolApprovalDecision,
} from "./governance/tool-approval-gate.js";
export {
  SYSTEM1_JUDGMENT_BACKENDS,
  checkApprovalRedLine,
  evaluateAnswerForMe,
  type AnswerForMeDecision,
  type AnswerForMeHumanDecision,
  type AnswerForMeOptions,
  type AnswerForMeOutcome,
  type AnswerForMeRequest,
  type ApprovalJudgedFact,
  type RedLineCheckResult,
} from "./governance/answer-for-me.js";
export {
  ToolPolicyGate,
  evaluateToolPolicyGate,
  inspectToolPolicyGate,
  makeToolPolicyGate,
  makeToolPolicyGateLayer,
  matchToolPolicyPattern,
  type ToolPolicyAction,
  type ToolPolicyScope,
  type ToolPolicyRequest,
  type ToolPolicyDecision,
  type ToolPolicyRule,
  type ToolPolicyConfig,
  type ToolUsageRecord,
  type ToolUsageKey,
  type ToolPolicyResetFilter,
  type ToolPolicyGateHandle,
} from "./governance/tool-policy-gate.js";
export {
  APPROVAL_POSTURES,
  narrowApprovalPosture,
  resolvePosturePolicyConfig,
  type ApprovalPosture,
  type PosturePolicyOptions,
} from "./governance/approval-posture.js";
export {
  combineApprovalVerdict,
  type ApprovalVerdict,
  type ApprovalVerdictInput,
} from "./governance/approval-verdict.js";
export {
  EXPIRED_GRANT_REPORT_WINDOW_MS,
  checkSafeFloor,
  checkMcpGrantRugPull,
  derivePauseReasonKind,
  formatExpiredGrantReason,
  hasInlineEvalFlag,
  matchTrustGrant,
  matchWorkspaceGlob,
  parseShellExactTarget,
  type ParsedShellExactTarget,
  type SafeFloorResult,
  type TrustGrantMatchInput,
  type TrustGrantMatchResult,
} from "./governance/trust-grant-matcher.js";
export {
  classifyShellCommandSegments,
  suggestTrustGrantsForRequest,
  type ShellSegmentClassification,
  type SuggestedTrustGrantOption,
  type SuggestTrustGrantsRequest,
} from "./governance/shell-trust-suggestions.js";
export { matchesAllowedTool } from "./governance/allowed-tools-match.js";
export { ToolResultCache, ToolResultCacheLive } from "./caching/index.js";
export type { ToolResultCacheConfig, ToolCacheStats } from "./caching/index.js";

// ─── Runtime ───
export { createToolsLayer, ToolsLayer } from "./runtime.js";

// ─── Adapters ───
export {
  createAgentTool,
  createRemoteAgentTool,
  createSpawnAgentTool,
  createSpawnAgentsTool,
  executeAgentTool,
  executeRemoteAgentTool,
  createSubAgentExecutor,
  buildParentContextPrefix,
  composeSubAgentDirectivePrompt,
  computeEffectiveTools,
  subAgentDepthRefusal,
  finalizeSubAgentResult,
  subAgentResultForDisplay,
  subAgentChildLedgerEntries,
  subAgentChildEnvelopes,
  resolveMaxRecursionDepth,
  SUB_AGENT_DIRECTIVE,
  MAX_RECURSION_DEPTH,
  MAX_PARENT_CONTEXT_CHARS,
  ALWAYS_INCLUDE_TOOLS,
  SPAWN_AGENT_TOOL_NAME,
  SPAWN_AGENTS_TOOL_NAME,
  DEFAULT_SPAWN_AGENT_TIMEOUT_MS,
  DEFAULT_SPAWN_AGENTS_TIMEOUT_MS,
} from "./adapters/agent-tool-adapter.js";
export type { SpawnToolOptions } from "./adapters/agent-tool-adapter.js";
// Spawn delegation guards: model allowlist check and requested-tools report.
export { resolveSpawnModel, reportRequestedTools } from "./adapters/spawn-delegation-guard.js";
export type { SpawnModelDecision, RequestedToolsReport } from "./adapters/spawn-delegation-guard.js";
// manage-agents: one model-facing tool to list/steer/stop/await this run's sub-agents (handler injected by runtime).
export {
  createManageAgentsTool,
  createManageAgentsHandler,
  parseManageAgentsArgs,
  backgroundNextStep,
  isBackgroundSpawnResult,
  MANAGE_AGENTS_TOOL_NAME,
  MANAGE_AGENTS_ACTIONS,
  MANAGE_AGENTS_DEFAULT_TIMEOUT_MS,
  MANAGE_AGENTS_MAX_TIMEOUT_MS,
} from "./adapters/manage-agents-tool.js";
export type {
  BackgroundSpawnResult,
  ManageAgentsAction,
  ManageAgentsArgs,
  ManageAgentsHandler,
} from "./adapters/manage-agents-tool.js";
export { filterToolsByAccess, buildSubAgentCharter } from "./adapters/sub-agent-access.js";
export type { SubAgentToolAccess, SubAgentCharterInput } from "./adapters/sub-agent-access.js";
export type { RemoteAgentClient, TaskResult, SubAgentConfig, SubAgentResult, SubAgentRawResult, SubAgentChildEnvelope, ParentContext, ParentContextItem } from "./adapters/agent-tool-adapter.js";

export { fetchJsonTool, HttpToolError } from "./adapters/http-tool-adapter.js";
export type { HttpToolOptions } from "./adapters/http-tool-adapter.js";

// ─── Tool Calling Drivers ───
export { NativeFCDriver } from "./drivers/native-fc-driver.js"
export { TextParseDriver } from "./drivers/text-parse-driver.js"
export { selectToolCallingDriver } from "./drivers/select-driver.js"
export { extractRationale, parseRationaleBlocks, stripRationaleBlocks } from "./drivers/rationale-parser.js"
export type { ToolCallingDriver, ExtractedCall, HealingAction, HealingResult, ParseMode, ToolCallDialectClaim, ToolCallObservation } from "./drivers/tool-calling-driver.js"

// ─── Healing Pipeline ───
export { runHealingPipeline } from "./healing/healing-pipeline.js"
// The one JSON repair primitive (lenient for tool-call args, quote-only for deliverables).
export { repairJsonLenient, repairJsonQuotes, isJsonFilePath, JSON_FILE_EXTENSIONS } from "./healing/json-repair.js"
export type { JsonRepairResult, JsonRepairEdit, JsonRepairRefusal } from "./healing/json-repair.js"

// ─── Judgment Healing Escalation (Task 12 — opt-in, ADD only) ───
export {
  runJudgmentHealing,
  buildJudgmentHealingState,
  buildJudgmentHealingQuestions,
} from "./healing/judgment-healing.js"

// ─── Builder ───
export { ToolBuilder } from "./tool-builder.js";
export type { BuiltTool, ToolBuilderHandler } from "./tool-builder.js";

// ─── Schema-Inferred Tool Factory ───
export { defineTool } from "./define-tool.js";
export { isReadOnlyTool, readOnlyTools, toolEffect, resolveToolEffect } from "./read-only.js";
export type { ToolEffect } from "./read-only.js";
export type {
  DefineToolOptions,
  DefinedTool,
  ToolSchema,
  ToolHandler,
} from "./define-tool.js";

// ─── Toolset (shared defaults factory) ───
export { defineToolset } from "./toolset.js";
export type { Toolset, ToolsetDefaults } from "./toolset.js";

// ─── Testing Helpers ───
export { testTool, mockFetchOnce } from "./testing.js";
export type { TestToolResult } from "./testing.js";

// ─── Tool Observability Envelope ───
export { withToolObservability, withToolRetry } from "./observability.js";
export type { ObservedToolResult, ToolObservabilityMeta } from "./observability.js";

// ─── Standard Schema (Zod / Valibot / ArkType interop) ───
export { isStandardSchema } from "./standard-schema.js";
export type { StandardSchemaV1 } from "./standard-schema.js";

// ─── Simple Tool Wrapper ───
export { tool } from "./define-tool-simple.js";
export type { SimpleTool } from "./define-tool-simple.js";

// ─── RAG Pipeline ───
export type { DocumentChunk, ChunkConfig } from "./rag/types.js";
export {
  chunkDocument,
  chunkBySentences,
  chunkByMarkdownSections,
} from "./rag/chunker.js";
export {
  loadText,
  loadMarkdown,
  loadJSON,
  loadCSV,
  loadHTML,
  detectAndLoad,
} from "./rag/loaders.js";
export {
  ragIngestTool,
  makeRagIngestHandler,
  makeInMemoryStoreCallback,
} from "./skills/rag-ingest.js";
export type { RagStoreCallback, RagMemoryStore } from "./skills/rag-ingest.js";
export {
  makeInMemorySearchCallback,
} from "./skills/rag-search.js";
export type { RagSearchCallback, RagSearchResult } from "./skills/rag-search.js";

// ─── Skill Meta-Tools ───
export {
  activateSkillTool,
  buildSkillContentXml,
  makeActivateSkillHandler,
} from "./skills/activate-skill.js";
export type {
  ResolvedSkill,
  ResolvedSkills,
  ActivateSkillContext,
  ActivateSkillRefusal,
  ActivateSkillResult,
} from "./skills/activate-skill.js";
export {
  readSkillFile,
  DEFAULT_SKILL_FILE_MAX_BYTES,
} from "./skills/skill-file-read.js";
export type { SkillFileRead } from "./skills/skill-file-read.js";
// Deprecated: the get-skill-section tool is removed; these helpers remain for
// one runtime test until skills step 4 deletes it.
export {
  parseSections,
  getSkillSection,
} from "./skills/get-skill-section.js";

// ─── Meta-Tools ───
export {
  contextStatusTool,
  makeContextStatusHandler,
} from "./skills/context-status.js";
export type { ContextStatusState } from "./skills/context-status.js";
export {
  finalAnswerTool,
  makeFinalAnswerHandler,
  shouldShowFinalAnswer,
  buildFinalAnswerDescription,
  buildFinalAnswerOutputDescription,
} from "./skills/final-answer.js";
export type {
  FinalAnswerVisibility,
  FinalAnswerState,
  FinalAnswerCapture,
  FinalAnswerDescriptionContext,
} from "./skills/final-answer.js";
export {
  requestUserInputTool,
  REQUEST_USER_INPUT_TOOL_NAME,
} from "./skills/request-user-input.js";

// ─── Completion Gaps Utility ───
export { detectCompletionGaps } from "./skills/completion-gaps.js";

// ─── Tool Call Resolver ───
export * from "./tool-calling/index.js";

// ─── Research Utilities ───
export { boundedMap } from "./research/bounded-parallel.js";
export type { BoundedMapResult } from "./research/bounded-parallel.js";
export { searchThenFetch } from "./research/search-then-fetch.js";
export type { SearchThenFetchOptions, SearchThenFetchResult } from "./research/search-then-fetch.js";
export { resolveThenRetrieve } from "./research/resolve-then-retrieve.js";
export type { ResolveThenRetrieveOptions } from "./research/resolve-then-retrieve.js";

// ─── Conductor's Suite Tools ───
export {
  DEFAULT_RECALL_FULL_RETURN_CAP_CHARS,
  RECALL_KEY_ALIASES,
  RECALL_REF_PATTERN,
  healRecallArgs,
  recallTool,
  makeRecallHandler,
  type RecallConfig,
} from "./skills/recall.js";
export {
  relateTool,
  makeRelateHandler,
  type RelateState,
  type RelateEntry,
} from "./skills/relate.js";
export {
  findTool,
  findToolFor,
  findDescriptionFor,
  makeFindHandler,
  type FindDescriptionOptions,
  type FindConfig,
  type FindState,
} from "./skills/find.js";
export {
  checkpointTool,
  makeCheckpointHandler,
  type CheckpointConfig,
} from "./skills/checkpoint.js";
export {
  discoverToolsTool,
  makeDiscoverToolsHandler,
  type AvailableLazyServer,
  type DiscoverToolsState,
} from "./skills/discover-tools.js";
export {
  todoTool,
  applyTodoChecklistAction,
  normalizeTodoAction,
  renderTodoChecklist,
  type TodoChecklistResult,
  type TodoPosture,
} from "./skills/todo.js";
export {
  briefTool,
  buildBriefResponse,
  computeEntropyGrade,
  mergeBriefAvailableSkills,
  type BriefInput,
  type BriefSkillEntry,
} from "./skills/brief.js";
export {
  pulseTool,
  buildPulseResponse,
  type PulseInput,
} from "./skills/pulse.js";

// ─── Structured request_user_input questions ───
export {
  QUESTION_TYPES,
  QuestionSchema,
  QuestionOptionSchema,
  parseRequest,
  validateAnswers,
  timeoutAnswer,
  formatAnswerErrors,
} from "./skills/user-input-questions.js";
export type {
  Question,
  QuestionType,
  QuestionOption,
  StructuredRequest,
  StructuredAnswer,
  QuestionAnswer,
  AnswerStatus,
  OverallStatus,
  AnswerError,
} from "./skills/user-input-questions.js";

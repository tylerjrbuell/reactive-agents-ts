// ─── Provider Capabilities ───
/**
 * Per-provider API-surface flags (tool calling, streaming, structured output,
 * logprobs). Orthogonal to {@link Capability}, which is the per-(provider,
 * model) spec.
 *
 * An earlier "Capability supersedes ProviderCapabilities" design intent
 * (annotated with `@deprecated v0.10.0 — Removed in v0.11.0`) was reverted
 * after wiki HS-18 audit (2026-05-20): the two types encode orthogonal
 * concerns — per-provider API flags vs per-model spec — and `Capability`
 * has no analogs for `supportsStreaming` / `supportsLogprobs` /
 * `supportsStructuredOutput`. Both types are now treated as permanent.
 *
 * See `packages/llm-provider/src/capabilities.ts` JSDoc for the full
 * taxonomy (ProviderCapabilities vs StructuredOutputCapabilities vs
 * Capability).
 */
export type { ProviderCapabilities, InputModality } from "./capabilities.js";
export { DEFAULT_CAPABILITIES } from "./capabilities.js";

/**
 * ─── Capability port (Phase 1 S1.1) ───
 * Per-(provider, model) capability descriptor. Orthogonal to
 * {@link ProviderCapabilities}; covers context window, tokenizer, tier,
 * and tool-call dialect. Resolution (probe → static-table → fallback)
 * lives in `capability-resolver.ts`.
 *
 * @unstable Surface may change without notice. Tier recorded in
 * `apps/docs/src/content/docs/reference/stability.md`.
 */
export {
  CapabilitySchema,
  ModelTierSchema,
  TokenizerFamilySchema,
  ToolCallDialectSchema,
  CapabilitySourceSchema,
  STATIC_CAPABILITIES,
  fallbackCapability,
  isOpenAIMaxCompletionFamily,
} from "./capability.js";
export {
  chatToolsRequireNoReasoning,
  chatToolsRequireResponses,
  CHAT_TOOLS_REQUIRE_NO_REASONING,
  CHAT_TOOLS_REQUIRE_RESPONSES,
} from "./capability-chat-tools.js";
export type {
  Capability,
  ModelTier,
  TokenizerFamily,
  ToolCallDialect,
  CapabilitySource,
} from "./capability.js";
/**
 * Provider-reported metadata tier: capability resolution for hosted models
 * discovered from a provider's live model list (`source: "inferred"`).
 */
export {
  registerReportedModelMetadata,
  reportedModelMetadataFor,
  capabilityFromReported,
} from "./capability-reported.js";
export type { ReportedModelMetadata } from "./capability-reported.js";
/**
 * Capability resolver — three-tier lookup: cached probe →
 * static table → conservative fallback. Ollama provider consumes this to
 * drive options.num_ctx per (provider, model).
 *
 * @unstable See note above on Capability port.
 */
export {
  resolveCapability,
  describeCapabilityResolution,
  type CapabilityResolution,
  // Public because the eager probe cannot cover every deployment: an air-gapped
  // host, a proxied gateway that doesn't expose /api/show, or a model the app
  // already knows the window for. Registering a capability once at startup is
  // then the supported alternative to editing STATIC_CAPABILITIES upstream.
  // (Only the test-reset seam used to be exported, which made the registry
  // effectively write-only for consumers.)
  registerProbedCapability,
  _resetProbedRegistryForTesting,
} from "./capability-resolver.js";
export type { CapabilityCache, ResolveCapabilityOptions } from "./capability-resolver.js";

// Ollama base-URL resolution — honours OLLAMA_ENDPOINT, Ollama's own
// OLLAMA_HOST, then OLLAMA_BASE. Exported so apps that surface an
// "Ollama host" setting can resolve it the same way the framework does.
export {
  resolveOllamaEndpoint,
  resolveOllamaTarget,
  checkOllamaConnection,
  DEFAULT_OLLAMA_ENDPOINT,
  type OllamaEnv,
} from "./ollama-endpoint.js";
export type { OllamaTarget, OllamaConnectionCheck } from "./ollama-endpoint.js";

// ─── Per-user provider key store (~/.reactive-agents/keys) ───
// `revealStoredKey` stays internal: `resolveProviderKey` is the only path to a stored key.
export {
  openProviderKeyStore,
  resolveProviderKeysDir,
  defaultProviderKeysDir,
  maskKey,
  redactKey,
  ProviderKeyStoreError,
  PROVIDER_KEYS_DIR_ENV,
  PROVIDER_KEYS_FILE,
  SECRET_KEY_FILE,
} from "./provider-key-store.js";
export type { ProviderKeyStore, ProviderKeyStoreOptions, StoredKeyStatus } from "./provider-key-store.js";
export { resolveProviderKey, resolveApiKey, isKeyedProvider, PROVIDER_KEY_ENV } from "./provider-key-resolve.js";
export type { ApiKeyResolution, KeyedProvider, NoKeyReason, ResolveApiKeyOptions } from "./provider-key-resolve.js";

// Canonical capability resolver (Sprint-1 B3β). The single function consumers
// should call when they need model-capability info; returns the canonical
// `Capability` shape from `@reactive-agents/core/contracts/capability`.
export { resolveCanonical, warnCapabilityFallback } from "./canonical-resolver.js";

// Eager capability prime — runs the provider's live discovery probe (Ollama
// /api/show) and writes through to the process-wide probed registry BEFORE the
// synchronous resolvers at build-validation + every reasoning iteration, so any
// pulled model resolves at its real window/dialect instead of the 2048 fallback.
export { primeCapability } from "./capability-prime.js";

// Per-provider capability discovery hook: how an unknown model id gets its real
// limits from the provider (Ollama /api/show, Gemini models.get, Anthropic
// GET /v1/models/{id}, LiteLLM /model/info). Register a discoverer to cover
// another provider; static rows still override it.
export {
  discoverCapability,
  registerCapabilityDiscoverer,
  capabilityDiscovererFor,
} from "./capability-discovery.js";
export type {
  CapabilityDiscoverer,
  CapabilityDiscoveryContext,
  DiscoverCapabilityOptions,
  DiscoveredCapability,
} from "./capability-discovery.js";
export { makeAnthropicCapabilityDiscoverer } from "./providers/anthropic-discovery.js";
export { makeLiteLLMCapabilityDiscoverer } from "./providers/litellm-discovery.js";
export type { DiscoveryFetch } from "./providers/discovery-common.js";

// Unknown hosted model: provisional hosted window (native tool calling,
// `provisional: true`) instead of the 2048-token local fallback.
export {
  HOSTED_PROVIDERS,
  HOSTED_PROVISIONAL_CONTEXT_TOKENS,
  hostedProvisionalCapability,
} from "./capability-provisional.js";

// Limits a provider stated in an error ("maximum context length is N tokens")
// are written to the model's capability by mapProviderError.
export { parseStatedLimit, learnedCapabilityLimitFor } from "./capability-learned.js";
export type { StatedLimit, LearnedCapabilityLimit } from "./capability-learned.js";

// Caller-declared capability — `.withModel({ numCtx })` fills the hole a failed
// probe leaves, instead of the build dying on a `source: "fallback"` window the
// user had already told us. Scoped form: `resolveCapability(p, m, { userNumCtx })`
// or `applyUserNumCtx`; the process-global register is deprecated.
export { registerUserSuppliedCapability } from "./capability-resolver.js";
export { applyUserNumCtx } from "./user-capability.js";
export type { PrimeCapabilityOptions } from "./capability-prime.js";

// ─── Types ───
export type {
  LLMProvider,
  EmbeddingConfig,
  ModelConfig,
  ModelPresetName,
  CacheControl,
  ImageSource,
  ContentBlock,
  ToolMessageBlock,
  CacheableContentBlock,
  LLMMessage,
  TokenUsage,
  StopReason,
  ToolDefinition,
  ToolCall,
  ToolChoice,
  CompletionRequest,
  CompletionResponse,
  LlmCallPurpose,
  LLMTraceContext,
  StreamEvent,
  StructuredCompletionRequest,
  TruncationStrategy,
  StructuredOutputCapabilities,
  TokenLogprob,
  ProviderTimings,
} from "./types.js";

// ─── Schemas ───
export {
  LLMProviderType,
  EmbeddingConfigSchema,
  DefaultEmbeddingConfig,
  ModelConfigSchema,
  ModelPresets,
  CacheControlSchema,
  ImageSourceSchema,
  TextContentBlockSchema,
  ImageContentBlockSchema,
  ToolUseContentBlockSchema,
  ToolResultContentBlockSchema,
  TokenUsageSchema,
  StopReasonSchema,
  ToolDefinitionSchema,
  ToolCallSchema,
  isToolCallRequired,
  CompletionResponseSchema,
  ProviderTimingsSchema,
  makeCacheable,
  isImageSource,
} from "./types.js";

// ─── Errors ───
export {
  LLMError,
  LLMRateLimitError,
  LLMTimeoutError,
  LLMParseError,
  LLMContextOverflowError,
  LLMMalformedOutputError,
  LLMOutputBudgetExhaustedError,
  LLMProviderFallbackExhaustedError,
} from "./errors.js";
export type {
  LLMErrors,
  ParseAttemptError,
  LLMErrorClassification,
  ProviderFallbackAttempt,
} from "./errors.js";
export { classifyProviderError, isLLMErrorClass, recoveryFor } from "./error-class.js";
export type { LLMErrorClass, LLMRecovery, ProviderErrorClassification, ProviderErrorFacts } from "./error-class.js";

// ─── Service Tags ───
export { LLMService } from "./llm-service.js";
export { LLMConfig, LLMConfigFromEnv, llmConfigFromEnv, readLLMConfigFromEnv } from "./llm-config.js";
export { PromptManager, PromptManagerLive } from "./prompt-manager.js";

// ─── Providers ───
export { AnthropicProviderLive } from "./providers/anthropic.js";
export { OpenAIProviderLive, GroqProviderLive, XAIProviderLive, makeOpenAICompatProvider } from "./providers/openai.js";
export { LocalProviderLive } from "./providers/local.js";
export { GeminiProviderLive } from "./providers/gemini.js";
export { LiteLLMProviderLive } from "./providers/litellm.js";
export { AiSdkProviderLive } from "./providers/ai-sdk-bridge.js";
export type {
  AiSdkLanguageModel,
  AiSdkLanguageModelV3,
  AiSdkLanguageModelV4,
  AiSdkProviderV4,
} from "./providers/ai-sdk-messages.js";
export { BedrockProviderLive } from "./providers/bedrock.js";

// ─── Testing ───
export { TestLLMService, TestLLMServiceLayer, type TestTurn, type ToolCallSpec, type ProviderQuirk } from "./testing.js";

// ─── Utilities ───
export {
  messageContentToString,
  truncateExchangeText,
  EXCHANGE_SYSTEM_PROMPT_MAX,
  EXCHANGE_MESSAGE_MAX,
} from "./exchange-projection.js";
export { estimateTokenCount, calculateCost } from "./token-counter.js";
export type { CacheUsage } from "./token-counter.js";
export { retryPolicy, isRetryableLLMError } from "./retry.js";
export type { PricingProvider, ModelPricing } from "./pricing.js";
export { openRouterPricingProvider, urlPricingProvider } from "./pricing.js";

// ─── PriceBook (model prices + exact per-call cost) ───
export {
  priceFor,
  priceSnapshotInfo,
  pricedModelIds,
  modelIdCandidates,
  registerReportedPrice,
  PriceBook,
  PriceBookLive,
} from "./price-book/price-book.js";
export {
  priceUsage,
  costFields,
  anthropicBillableUsage,
  openAICompatBillableUsage,
  geminiBillableUsage,
  BillableUsageSchema,
  type BillableUsage,
  type PricedUsage,
  type CostFields,
} from "./price-book/price-usage.js";
export {
  PriceEntrySchema,
  PriceRatesSchema,
  PriceTierSchema,
  PriceSourceSchema,
  ModelPricingSchema,
  PricingRowSchema,
  markRemotePricing,
  type PricingRow,
  type PriceEntry,
  type PriceRates,
  type PriceTier,
  type PriceSource,
  type PriceEntrySource,
  type PricingRegistry,
} from "./price-book/schema.js";
export { buildPriceSnapshot, renderPriceSnapshotModule, LITELLM_PRICES_URL } from "./price-book/snapshot-generator.js";

// ─── Cost Instrumentation ───
export { billedInputTokens, type BilledTokens, type UsageLike } from "./billed-tokens.js";

// ─── Structured Output Schemas ───
export {
  ReActActionSchema,
  PlanSchema,
  ReflectionSchema,
  StrategySelectionSchema,
  ThoughtEvaluationSchema,
  ComplexityAnalysisSchema,
} from "./structured-output.js";
export type {
  ReActAction,
  Plan,
  Reflection,
  StrategySelection,
  ThoughtEvaluation,
  ComplexityAnalysis,
} from "./structured-output.js";

/**
 * ─── Structured usage sink (Issue #232 Gap 1) ───
 * Fiber-local ambient ref populated by `completeStructured()` with the
 * provider-reported token usage (summed across parse-retry attempts). Read by
 * the observable LLM wrapper in `@reactive-agents/reasoning` to meter
 * structured calls against the run-scoped budget.
 */
export { StructuredUsageRef } from "./structured-parse-retry.js";
export type { StructuredCallUsage, StructuredAttemptResult } from "./structured-parse-retry.js";

// ─── Provider Defaults ───
export { PROVIDER_DEFAULT_MODELS, getProviderDefaultModel } from "./provider-defaults.js";

// ─── Model catalog (UI / Cortex) ───
export {
  listFrameworkModelsForProvider,
  type FrameworkModelOption,
} from "./model-catalog.js";

// ─── Live model discovery ───
export {
  listProviderModels,
  resolveProviderModels,
  isChatModel,
  clearModelDiscoveryCache,
  type DiscoveredModel,
  type ListProviderModelsOptions,
  type ResolvedProviderModels,
} from "./model-discovery.js";
export { ModelDiscoveryError, OllamaAuthError, UnknownProviderError } from "./errors.js";

// ─── Runtime ───
export {
  createLLMProviderLayer,
  createLLMProviderLayerWithConfig,
  type ProviderModelParams,
} from "./runtime.js";
export {
  LLM_PROVIDER_LAYER_NAMES,
  LLM_PROVIDER_NAMES,
  type ProviderLayerName,
  type LLMProviderName,
} from "./provider-layer-select.js";

// ─── Thinking / Reasoning Budget ───
export {
  resolveThinkingEnabled,
  reserveThinkingBudget,
  THINKING_MIN,
  THINKING_MAX,
} from "./thinking/index.js";
export type { ThinkingOptions } from "./thinking/index.js";

// ─── Shared Param Resolution (F1/F4 + stopReason consolidation, 2026-07-07) ───
export { clampOutputBudget } from "./params/output-budget.js";
export {
  resolveCloudTimeoutMs,
  DEFAULT_CLOUD_TIMEOUT_MS,
} from "./params/cloud-timeout.js";
export { mapStopReason } from "./params/stop-reason.js";

// ─── Embedding Cache ───
export { makeEmbeddingCache } from "./embedding-cache.js";
export type { EmbeddingCache } from "./embedding-cache.js";

// ─── Circuit Breaker ───
export { makeCircuitBreaker } from "./circuit-breaker.js";
export type { CircuitBreaker } from "./circuit-breaker.js";
export { defaultCircuitBreakerConfig } from "./retry.js";
export type { CircuitBreakerConfig } from "./retry.js";

// ─── Provider Fallback Chain ───
export {
  ProviderFallbackEntrySchema,
  ProviderFallbackTransitionSchema,
  isQuotaExhaustedError,
  isCircuitBreakerOpenError,
  isFallbackEligibleError,
  fallbackReasonFor,
  findProviderFallbackExhaustedError,
  lastFallbackExhaustedSlot,
  makeProviderFallbackService,
  withProviderFallback,
} from "./fallback-chain.js";
export type {
  ProviderFallbackEntry,
  ProviderFallbackTarget,
  ProviderFallbackTransition,
  FallbackEligibilityOptions,
  ProviderFallbackOptions,
  ResolvedFallbackTarget,
} from "./fallback-chain.js";

// ─── Rate Limiter ───
export { makeRateLimiter } from "./rate-limiter.js";
export type { RateLimiterConfig, RateLimiter } from "./rate-limiter.js";
export { makeRateLimitedProvider } from "./rate-limited-provider.js";

// ─── Validation ───
export { validateAndRepairMessages } from "./validation.js";

/**
 * ─── Provider Behavior Adapters ───
 * Composable per-tier prompt/guidance hooks. Live contract (all hooks have
 * kernel/provider call sites): continuationHint, errorRecovery,
 * synthesisPrompt, qualityCheck (kernel phases) + parseToolCalls (every
 * provider's complete()/stream()).
 *
 * `selectAdapter` composes: tier adapter is the base; a resolved
 * ModelCalibration overlays on top via `composeAdapters` (calibrated hook
 * wins where set, tier hook survives where not — calibration is additive,
 * never capability-removing).
 *
 * History: taskFraming / toolGuidance / systemPromptPatch were removed
 * 2026-07-19 after their sole call sites died in `279b61fb` (see adapter.ts
 * header).
 *
 * @unstable `selectAdapter` resolution + tier dispatch may change without notice.
 */
export {
  type ProviderAdapter,
  type AdapterSelection,
  defaultAdapter,
  localModelAdapter,
  midModelAdapter,
  selectAdapter,
  composeAdapters,
} from "./adapter.js";

/**
 * ─── Calibration ───
 * Three-tier calibration store + alias accumulation (N≥3 gate) + ExperienceSummary
 * materialization. Drives `buildCalibratedAdapter` selection.
 *
 * @unstable Not externally validated. May change without notice.
 */
export {
  ModelCalibrationSchema,
  loadCalibration,
  loadDialectPriorClaim,
  normalizeModelId,
  clearCalibrationCache,
  buildCalibratedAdapter,
  ALIAS_FREQUENCY_THRESHOLD,
  shouldWriteAlias,
  accumulateAliasObservation,
  confirmedAliases,
  materializeExperienceSummary,
  formatToolGuidanceFromSummary,
} from "./calibration.js";
export type {
  ModelCalibration,
  ProfileOverrides,
  AliasObservationState,
  ExperienceSummary,
} from "./calibration.js";

/**
 * ─── Proxy-aware fetch ───
 * Honour HTTPS_PROXY / HTTP_PROXY / NO_PROXY. `proxyFetch()` returns a fetch
 * that tunnels through the proxy named by the environment, or undefined when
 * none is set; `providerFetch` is a drop-in for the global fetch that does the
 * same per call; `resolveProxyFor(url)` returns the proxy URL a request to
 * `url` must use, or undefined for a direct connection.
 */
export { proxyFetch, providerFetch, resolveProxyFor } from "./providers/proxy-fetch.js";

export { checkDigest, onModelDigestStale } from "./model-digest.js";
export type { DigestStaleness, ModelDigestStaleEvent } from "./model-digest.js";

/**
 * ─── Calibration Runner ───
 * @unstable See Calibration section above.
 */
export { runCalibrationProbes, majority, median } from "./calibration-runner.js";

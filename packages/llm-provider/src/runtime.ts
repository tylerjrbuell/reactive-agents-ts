import { Effect, Layer } from "effect";
import { LLMConfig, LLMConfigFromEnv, readLLMConfigFromEnv } from "./llm-config.js";
import { LLMService } from "./llm-service.js";
import { LLM_PROVIDER_NAMES, selectProviderLayer } from "./provider-layer-select.js";
import type { LLMProviderName, ProviderLayerName } from "./provider-layer-select.js";
import { PromptManagerLive } from "./prompt-manager.js";
import { TestLLMServiceLayer } from "./testing.js";
import type { TestTurn } from "./testing.js";
import { makeEmbeddingCache } from "./embedding-cache.js";
import { makeCircuitBreaker } from "./circuit-breaker.js";
import type { CircuitBreakerConfig } from "./retry.js";
import type { PricingRegistry } from "./price-book/schema.js";
import type { AiSdkLanguageModel } from "./providers/ai-sdk-messages.js";
import type { ThinkingOptions } from "./thinking/index.js";

/**
 * Layer that wraps the underlying LLMService.embed() with a content-hash
 * deduplication cache. Identical texts get cached embeddings without an API call.
 */
const EmbeddingCacheLayer = Layer.effect(
  LLMService,
  Effect.gen(function* () {
    const llm = yield* LLMService;
    const cache = makeEmbeddingCache(llm.embed);
    return LLMService.of({ ...llm, embed: cache.embed });
  }),
);

/**
 * Layer that wraps LLMService.complete() and stream() with a circuit breaker.
 * After N consecutive failures, fast-fails without hitting the provider.
 */
const makeCircuitBreakerLayer = (config?: Partial<CircuitBreakerConfig>) =>
  Layer.effect(
    LLMService,
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const breaker = makeCircuitBreaker(config);
      return LLMService.of({
        ...llm,
        complete: (req) => breaker.protect(llm.complete(req)),
        stream: (req) => breaker.protect(llm.stream(req)),
      });
    }),
  );
/**
 * Per-run model parameters accepted by `createLLMProviderLayer`. Each set field
 * overrides the matching `LLMConfig` value; unset fields leave the env-derived
 * config unchanged. `baseUrl` / `apiKey` / `headers` feed `LLMConfig.providerConfig`.
 */
export interface ProviderModelParams {
  readonly thinking?: boolean;
  readonly thinkingOptions?: ThinkingOptions;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly numCtx?: number;
  readonly numCtxPolicy?: "demand" | "fixed";
  readonly seed?: number;
  readonly ollamaTimeoutMs?: number;
  readonly ollamaKeepAlive?: string | number;
  readonly openaiPromptCacheKey?: string;
  readonly anthropicCacheTtl?: "5m" | "1h";
  /** Anthropic prompt-cache TTL from `.withModel`; wins over `anthropicCacheTtl` (`.withProvider`). */
  readonly cacheTtl?: "5m" | "1h";
  /**
   * Opt-in: place a prompt-cache breakpoint on the system prompt (Anthropic
   * system block, Bedrock cachePoint). Copied to `LLMConfig.cacheSystemPrompt`;
   * unset = off, wire unchanged.
   */
  readonly cacheSystemPrompt?: boolean;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** `"ai-sdk"` only: the Vercel AI SDK language model to drive. */
  readonly languageModel?: AiSdkLanguageModel;
}

/**
 * Create the LLM provider layer for a specific provider.
 * Uses env vars for configuration by default.
 *
 * Circuit breaker behavior:
 *   - undefined (default) → enabled with `defaultCircuitBreakerConfig`
 *     (5 consecutive failures → OPEN, 30s cooldown). The framework's stance
 *     is that critical resilience primitives ship default-on; users who
 *     observe their provider during chaos tests can opt out.
 *   - `false` → disabled entirely (use for tests that intentionally fault
 *     the provider in tight loops).
 *   - `Partial<CircuitBreakerConfig>` → enabled with the supplied overrides
 *     merged into the defaults.
 *
 * Test provider (`provider === "test"`) never reaches the circuit-breaker
 * wrapper — it short-circuits earlier in this function.
 *
 * An unknown provider name (e.g. a typo) yields a layer that fails with
 * `UnknownProviderError` (bad value + valid names) when built; it never
 * falls back to another provider.
 */
export const createLLMProviderLayer = (
  provider: LLMProviderName = "anthropic",
  testScenario?: TestTurn[],
  model?: string,
  modelParams?: ProviderModelParams,
  circuitBreaker?: Partial<CircuitBreakerConfig> | false,
  pricingRegistry?: PricingRegistry,
) => {
  if (provider === "test") {
    return Layer.mergeAll(
      // Scenario-less default is NON-EMPTY: a healthy real provider never
      // returns an empty completion, and the engine's empty-output invariant
      // (2026-07-11) honestly fails runs that ship nothing — a bare
      // `.withProvider("test")` smoke run should model the healthy case.
      TestLLMServiceLayer(testScenario ?? [{ text: "Test response." }]),
      PromptManagerLive,
    );
  }

  const configOverrides: Record<string, unknown> = {};
  if (model) configOverrides.defaultModel = model;
  if (modelParams?.thinking !== undefined) configOverrides.thinking = modelParams.thinking;
  if (modelParams?.thinkingOptions !== undefined) configOverrides.thinkingOptions = modelParams.thinkingOptions;
  if (modelParams?.temperature !== undefined) configOverrides.defaultTemperature = modelParams.temperature;
  if (modelParams?.maxTokens !== undefined) configOverrides.defaultMaxTokens = modelParams.maxTokens;
  if (modelParams?.numCtx !== undefined) configOverrides.explicitNumCtx = modelParams.numCtx;
  if (modelParams?.numCtxPolicy !== undefined) configOverrides.numCtxPolicy = modelParams.numCtxPolicy;
  // Run-level decoding seed (LLMConfig.defaultSeed); a per-request seed still wins.
  if (modelParams?.seed !== undefined) configOverrides.defaultSeed = modelParams.seed;
  if (modelParams?.ollamaTimeoutMs !== undefined) configOverrides.ollamaTimeoutMs = modelParams.ollamaTimeoutMs;
  // How long Ollama keeps the model loaded between calls (LLMConfig.ollamaKeepAlive; default "5m").
  if (modelParams?.ollamaKeepAlive !== undefined) configOverrides.ollamaKeepAlive = modelParams.ollamaKeepAlive;
  // Opt-in prompt-cache knobs (LLMConfig.openaiPromptCacheKey / anthropicCacheTtl); unset = wire unchanged.
  if (modelParams?.openaiPromptCacheKey !== undefined) configOverrides.openaiPromptCacheKey = modelParams.openaiPromptCacheKey;
  const resolvedCacheTtl = modelParams?.cacheTtl ?? modelParams?.anthropicCacheTtl;
  if (resolvedCacheTtl !== undefined) configOverrides.anthropicCacheTtl = resolvedCacheTtl;
  if (modelParams?.cacheSystemPrompt !== undefined) configOverrides.cacheSystemPrompt = modelParams.cacheSystemPrompt;
  // Single generic override: apiKey is read by every adapter; baseUrl/headers
  // by the OpenAI-compatible ones — see LLMConfig.providerConfig JSDoc.
  if (modelParams?.baseUrl !== undefined || modelParams?.apiKey !== undefined || modelParams?.headers !== undefined || modelParams?.languageModel !== undefined) {
    configOverrides.providerConfig = {
      baseUrl: modelParams?.baseUrl,
      apiKey: modelParams?.apiKey,
      headers: modelParams?.headers,
      languageModel: modelParams?.languageModel,
    };
  }
  if (pricingRegistry) configOverrides.pricingRegistry = pricingRegistry;

  const configLayer = Object.keys(configOverrides).length > 0
    ? Layer.sync(LLMConfig, () => LLMConfig.of({ ...readLLMConfigFromEnv(), ...configOverrides }))
    : LLMConfigFromEnv;

  // Unknown name → a layer failing with UnknownProviderError, never a fallback.
  const providerLayer = selectProviderLayer(provider, LLM_PROVIDER_NAMES);

  const baseProviderLayer = providerLayer.pipe(Layer.provide(configLayer));

  // Stack: provider → circuit breaker (default-on) → embedding cache.
  // Explicit `false` opts out; any other value enables with defaults +
  // user-supplied overrides merged on top.
  const circuitBreakerEnabled = circuitBreaker !== false;
  const breakerConfig: Partial<CircuitBreakerConfig> | undefined =
    typeof circuitBreaker === "object" ? circuitBreaker : undefined;

  const llmLayer = circuitBreakerEnabled
    ? EmbeddingCacheLayer.pipe(
        Layer.provide(
          makeCircuitBreakerLayer(breakerConfig).pipe(
            Layer.provide(baseProviderLayer),
          ),
        ),
      )
    : EmbeddingCacheLayer.pipe(Layer.provide(baseProviderLayer));

  return Layer.mergeAll(llmLayer, PromptManagerLive);
};

/**
 * LLM layer with custom config (for programmatic use).
 */
export const createLLMProviderLayerWithConfig = (
  config: typeof LLMConfig.Service,
  provider: ProviderLayerName = "anthropic",
) => {
  const configLayer = Layer.succeed(LLMConfig, config);

  // Unknown name → a layer failing with UnknownProviderError, never a fallback.
  const providerLayer = selectProviderLayer(provider);

  const baseProviderLayer = providerLayer.pipe(Layer.provide(configLayer));

  return Layer.mergeAll(
    EmbeddingCacheLayer.pipe(Layer.provide(baseProviderLayer)),
    PromptManagerLive,
  );
};

/**
 * Model-reliability + runtime-layer withers for ReactiveAgentBuilder
 * (2026-10-20 builder decomp, GH #218 / HS-248).
 *
 * Class methods on the builder are thin delegates that mutate state via these
 * helpers and return `this` for chaining; public-contract JSDoc moved verbatim.
 */
import { Effect, Layer } from 'effect'
import { errorMessage } from '@reactive-agents/core'
import { resolveTraceDir } from '@reactive-agents/trace'
import type {
  LLMErrors,
  LLMService,
  ProviderFallbackTarget,
  ProviderFallbackTransition,
} from '@reactive-agents/llm-provider'
import type * as ObserveModule from '@reactive-agents/observe'
import { ExecutionError } from '../../errors.js'
import type { OnQuotaExhaustedHook } from '../../services/bot-lifecycle-hooks.js'
import type { BuilderState } from './_state.js'

type ObserveLoader = () => Promise<typeof ObserveModule>

let observeLoaderOverride: ObserveLoader | null = null

/**
 * Override the lazy `@reactive-agents/observe` dynamic import in unit tests.
 * Always reset with `null` in `afterEach`.
 *
 * @internal exported for unit testing only
 */
export function _setObserveLoaderForTesting(loader: ObserveLoader | null): void {
    observeLoaderOverride = loader
}

const isMissingObserveError = (error: unknown): boolean => {
    if (typeof error === 'object' && error !== null) {
        const code = (error as { readonly code?: unknown }).code
        if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') return true
    }
    return /cannot find (package|module)|could not resolve|module not found/i.test(errorMessage(error))
}

/**
 * Sets programmatic pricing for specific models.
 * Useful for explicitly overriding costs for known or custom models.
 *
 * @param registry - Record mapping model IDs to $/1M-token rates: `input` and
 *   `output` required; `cacheRead`, `cacheWrite5m`, `cacheWrite1h` optional
 *   (an omitted cache rate bills those tokens at `input`)
 * @returns `this` for chaining
 * Models without a user price are priced from the bundled PriceBook snapshot
 * (`priceFor` in `@reactive-agents/llm-provider`); a model in neither has an
 * UNKNOWN price (cost absent, never $0). User pricing always wins, including
 * over rows fetched by `withDynamicPricing`.
 */
export const applyWithModelPricing = (state: BuilderState,     registry: Record<
        string,
        import('@reactive-agents/llm-provider').ModelPricing
    >) => {
    state._pricingRegistry = { ...state._pricingRegistry, ...registry }
}


/**
 * Register a remote/dynamic pricing provider.
 * Fetches latest pricing data during `.buildEffect()` or `.build()`.
 *
 * @param provider - PricingProvider implementation (e.g., `openRouterPricingProvider`);
 *   its rows may carry the optional cache rates of `ModelPricing`
 * @returns `this` for chaining
 * Remote rows never override `withModelPricing`. Without `withStrictValidation`,
 * a failed fetch never fails the build: it warns (`LoadBearingFailure:dynamic-pricing`)
 * and prices from user pricing plus the bundled PriceBook snapshot.
 * Dynamic pricing providers can also register with the
 * `CapabilityRegistry` directly; this explicit builder wiring is handy
 * for ad-hoc overrides scoped to a single agent.
 */
export const applyWithDynamicPricing = (state: BuilderState,     provider: import('@reactive-agents/llm-provider').PricingProvider) => {
    state._pricingProvider = provider
}


/**
 * Enable circuit breaker for LLM provider calls.
 *
 * After `failureThreshold` consecutive failures, the breaker opens and fast-fails
 * without hitting the provider. After `cooldownMs`, it enters half-open state
 * to test if the provider has recovered.
 *
 * @param config - Optional circuit breaker thresholds
 * @param config.failureThreshold - Consecutive failures before opening the breaker. Default: 5
 * @param config.cooldownMs - Cooldown ms before half-open. Default: 30000
 * @param config.halfOpenRequests - Deprecated, no effect: the half-open state always allows exactly one test request.
 * @returns `this` for chaining
 * @see {@link HarnessProfile.balanced} — composable preset that ships
 *   the breaker enabled with sensible thresholds. Use this method (or
 *   `.compose(...)` / environment config) to override those thresholds.
 */
export const applyWithCircuitBreaker = (state: BuilderState,     config?: Partial<
        import('@reactive-agents/llm-provider').CircuitBreakerConfig
    >) => {
    state._circuitBreakerConfig = config ?? {}
}


/**
 * Disable the default-on circuit breaker for non-test providers. Useful for
 * chaos tests that intentionally fault the provider in tight loops (otherwise
 * the breaker would trip after 5 consecutive failures and the test would see
 * fast-fail errors instead of the underlying fault).
 *
 * @returns `this` for chaining
 * @example .withoutCircuitBreaker()
 * @see {@link HarnessProfile.lean} — composable preset that disables
 *   registry default-on capabilities (including the breaker) wholesale.
 *   Use this method when you want to drop only the breaker.
 */
export const applyWithoutCircuitBreaker = (state: BuilderState, ) => {
    state._circuitBreakerConfig = false
}


/**
 * Enable rate limiting for LLM requests. Throttles outbound API calls using
 * a sliding window algorithm to prevent 429 errors before they occur.
 *
 * Configurable per-minute request limits, per-minute token limits (estimated),
 * and maximum concurrent in-flight requests.
 *
 * @param config - Optional rate limiter thresholds
 * @param config.requestsPerMinute - Max requests per minute. Default: 60
 * @param config.tokensPerMinute - Max estimated input tokens per minute. Default: 100000
 * @param config.maxConcurrent - Max concurrent in-flight requests. Default: 10
 * @returns `this` for chaining
 * @example .withRateLimiting({ requestsPerMinute: 30, tokensPerMinute: 50_000 })
 * Limits are also resolved from provider metadata + `CapabilityRegistry`
 * defaults; use this explicit override to pin a per-deployment policy.
 */
export const applyWithRateLimiting = (state: BuilderState,     config?: import('@reactive-agents/llm-provider').RateLimiterConfig) => {
    state._rateLimiterConfig = config ?? {}
}


/**
 * Policy options accepted by `.withFallbacks(chain, options)` or inside
 * `.withFallbacks({ chain, ... })`.
 */
export interface FallbackBuilderPolicyOptions {
    /** When true, also fail over on HTTP 401/403 authentication errors (default: false). */
    readonly failoverOnAuth?: boolean
    /** When true, fail over on any LLM error including 4xx caller errors (default: false). */
    readonly failoverOnAllErrors?: boolean
    /** Custom predicate overriding default failover eligibility. */
    readonly shouldFailover?: (error: LLMErrors) => boolean
    /** Optional observer invoked on every failover transition. */
    readonly onFallback?: (
        transition: ProviderFallbackTransition,
    ) => Effect.Effect<void, never> | void
    /** Optional lifecycle hook invoked when a provider or the entire fallback chain exhausts quota/providers. */
    readonly onQuotaExhausted?: OnQuotaExhaustedHook
}

/**
 * Config object accepted by `.withFallbacks(config)`.
 *
 * Supports both the legacy `{ providers }` provider-name list and the full
 * typed `{ chain }` provider/model priority list backed by
 * `@reactive-agents/llm-provider`'s `withProviderFallback`.
 */
export interface FallbackBuilderConfig extends FallbackBuilderPolicyOptions {
    /** Ordered provider names (primary first). */
    readonly providers?: readonly string[]
    /** Ordered provider/model priority chain. */
    readonly chain?: readonly ProviderFallbackTarget[]
}

/**
 * Configure a provider/model fallback priority chain for graceful degradation.
 *
 * Backed by `@reactive-agents/llm-provider`'s `withProviderFallback`. Entries
 * are tried in order on `complete()`, `stream()` (strictly before the first
 * content token is emitted), `completeStructured()`, and `embed()`. By default,
 * failover triggers on retryable/quota/availability errors (429 rate limits,
 * quota exhaustion, 5xx/network outages, timeouts, and open circuit breakers)
 * while NOT masking caller/auth/validation bugs unless explicitly opted in.
 * Each switch publishes a `ProviderFallbackActivated` event on `EventBus`, and
 * exhausting every provider fails with `LLMProviderFallbackExhaustedError`
 * (including `quotaExhausted` state so persistent bots can pause cleanly).
 *
 * Accepts either:
 * - An ordered array of `{ provider, model?, apiKey?, baseUrl?, ... }` entries
 *   (plus optional policy options as second argument), OR
 * - A config object `{ providers?, chain?, failoverOnAuth?, failoverOnAllErrors?, shouldFailover?, onFallback? }`.
 *
 * @param configOrChain - Priority chain array or fallback config object
 * @param options - Optional failover policy when passing a chain array
 * @returns `this` for chaining
 */
export const applyWithFallbacks = (
    state: BuilderState,
    configOrChain: FallbackBuilderConfig | readonly ProviderFallbackTarget[],
    options?: FallbackBuilderPolicyOptions,
) => {
    if (Array.isArray(configOrChain)) {
        state._fallbackConfig = {
            chain: [...configOrChain],
            ...(options ?? {}),
        }
        return
    }
    const cfg = configOrChain as FallbackBuilderConfig
    state._fallbackConfig = {
        ...(cfg.providers !== undefined ? { providers: [...cfg.providers] } : {}),
        ...(cfg.chain !== undefined ? { chain: [...cfg.chain] } : {}),
        ...(cfg.failoverOnAuth !== undefined ? { failoverOnAuth: cfg.failoverOnAuth } : {}),
        ...(cfg.failoverOnAllErrors !== undefined ? { failoverOnAllErrors: cfg.failoverOnAllErrors } : {}),
        ...(cfg.shouldFailover !== undefined ? { shouldFailover: cfg.shouldFailover } : {}),
        ...(cfg.onFallback !== undefined ? { onFallback: cfg.onFallback } : {}),
        ...(cfg.onQuotaExhausted !== undefined ? { onQuotaExhausted: cfg.onQuotaExhausted } : {}),
    }
}


/**
 * Compose additional Effect-TS layers into the runtime.
 *
 * Advanced feature for adding custom services or dependencies.
 * Layers are merged into the main runtime layer stack.
 *
 * Does NOT reach `LLMService`: this merges at terminal composition and only
 * overrides late-bound tags, but `LLMService` is captured upstream of that,
 * at construction time, for every builder (kernel arm, since Move 1,
 * 2026-08-13). A layer providing `LLMService` here silently binds nothing —
 * the real configured provider still answers every call. Use
 * `withReplayLLM()` to override `LLMService` (e.g. for deterministic
 * replay/recording in tests).
 *
 * @param layers - Effect-TS Layer(s) to add
 * @returns `this` for chaining
 */
export const applyWithLayers = (state: BuilderState, layers: Layer.Layer<never, unknown, unknown>) => {
    state._extraLayers = layers
}


/**
 * Export OpenInference spans for this agent's runs (Wave 6.7).
 *
 * One glue over the existing `OpenInferenceTracerLayer`: subscribes the
 * agent's EventBus to an OpenTelemetry tracer with OpenInference semantic
 * attributes (agent/LLM/tool spans). Merges with any `.withLayers()` layers
 * rather than replacing them.
 *
 * Destination is configured once per process, NOT per agent — via
 * `setupOpenInferenceExporter()` or the standard
 * `OTEL_EXPORTER_OTLP_ENDPOINT` env var (see `@reactive-agents/observe`).
 * There is deliberately no `endpoint` option here: exporter setup
 * registers a process-global provider, so per-agent endpoints would stack
 * providers and leak exporters. Without a configured exporter the spans
 * still build against the global tracer (observable via any registered
 * provider, e.g. an in-memory exporter in tests).
 *
 * Ordering vs `.withLayers()`: this wither MERGES into any existing
 * extra layers, but `.withLayers()` ASSIGNS (replaces). Call
 * `.withOpenInference()` AFTER `.withLayers()` to keep both; the reverse
 * order drops the tracer layer. Idempotent — calling twice subscribes once.
 *
 * @returns `this` for chaining
 */
export const applyWithOpenInference = (state: BuilderState, ) => {
    // Idempotent: a second call is a no-op (merging the same layer twice
    // would double-subscribe EventBus → duplicate spans).
    if (state._openInferenceAdded === true) return
    state._openInferenceAdded = true
    // `@reactive-agents/observe` (OpenTelemetry trace SDK) loads when the
    // runtime builds this layer, so agents without `.withOpenInference()`
    // never import it (startup budget, tests/startup-budget.test.ts).
    const OpenInferenceTracerLayer = Layer.unwrapEffect(
        Effect.tryPromise({
            try: () =>
                observeLoaderOverride !== null
                    ? observeLoaderOverride()
                    : import('@reactive-agents/observe'),
            catch: (cause) =>
                new ExecutionError({
                    taskId: 'builder',
                    phase: 'bootstrap',
                    message: isMissingObserveError(cause)
                        ? 'Install @reactive-agents/observe to use .withOpenInference() ' +
                          '(e.g. `bun add @reactive-agents/observe` or `npm install @reactive-agents/observe`).'
                        : `Failed to load @reactive-agents/observe for .withOpenInference(): ${errorMessage(cause)}`,
                    cause,
                }),
        }).pipe(
            Effect.map((m) => m.OpenInferenceTracerLayer),
        ),
    )
    state._extraLayers = state._extraLayers
        ? Layer.mergeAll(state._extraLayers, OpenInferenceTracerLayer)
        : OpenInferenceTracerLayer
}


/**
 * Replace the base LLMService the whole runtime builds on (reasoning,
 * engine, memory) with a custom layer — the deterministic-replay keystone.
 *
 * Unlike `withLayers()`, which merges at the terminal composition and so
 * can only override late-bound tags (ToolService), this swaps in upstream
 * of every consumer that captures LLMService at construction. Pass a replay
 * LLM layer to run the entire harness against recorded model responses with
 * no live provider.
 *
 * @param layer - an Effect Layer providing LLMService, with no unresolved
 * requirements or errors — it must be able to run standalone as the
 * whole-runtime replacement for the base `LLMService` layer.
 */
export const applyWithReplayLLM = (state: BuilderState, layer: Layer.Layer<LLMService>) => {
    state._llmOverrideLayer = layer
}


/**
 * Enable JSONL trace persistence.
 *
 * Each run writes a `<runId>.jsonl` file to `dir` containing all trace events
 * (entropy scores, reactive decisions, strategy switches).
 *
 * @param opts.dir - Directory to write JSONL files (default: `~/.reactive-agents/traces` —
 *   same canonical location `defaultTracingConfig()` uses when tracing is
 *   left on its implicit default, and the one `rax diagnose` reads by
 *   default. Previously defaulted to the cwd-relative `.reactive-agents/traces`,
 *   which silently diverged from that location — every trace written by an
 *   explicit `.withTracing()` call was invisible to `rax diagnose` unless
 *   the agent happened to run from the CLI's own cwd. Fixed 2026-09-04.
 *   The default now comes from `resolveTraceDir()`, so it also honors
 *   `REACTIVE_AGENTS_TRACE_DIR` and the NODE_ENV=test temp dir.)
 *
 * Composable equivalent: `.withObservability({ tracing: { dir } })` or
 *   the `REACTIVE_AGENTS_TRACE` env config (process-wide) — tracing also
 *   rides the observability stack.
 */
export const applyWithTracing = (state: BuilderState, opts: { dir?: string } = {}) => {
    state._tracingConfig = { dir: opts.dir ?? resolveTraceDir() }
}

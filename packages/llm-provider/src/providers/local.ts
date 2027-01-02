import { Effect, Layer, Stream, Schema, JSONSchema } from 'effect'
import { LLMService } from '../llm-service.js'
import { LLMConfig } from '../llm-config.js'
import type { ProviderCapabilities } from '../capabilities.js'
import { LLMTimeoutError } from '../errors.js'
import type { LLMErrors } from '../errors.js'
import { mapProviderError } from '../provider-error.js'
import { runStructuredParseWithRetry } from '../structured-parse-retry.js'
import { ollamaStructuredAttempt } from './ollama-structured-attempt.js'
import type {
    CompletionResponse,
    StreamEvent,
    LLMMessage,
    ToolCall,
    TokenLogprob,
} from '../types.js'
import { estimateTokenCount } from '../token-counter.js'
import { mergeOllamaCallFacts, ollamaLogprobs, ollamaUsage, resolveOllamaKeepAlive, withOllamaResolvedParams, withOllamaTimings, watchOllamaLoadedCtx, type OllamaCallFacts } from './ollama-call-facts.js'
import { makeLeadingReasoningSplitter, splitLeadingReasoning, thinkingOffOutcome } from '../thinking/leaked-reasoning.js'
import { retryStreamBeforeFirstEmission, withRetryAndTimeout } from '../retry.js'
import { getProviderDefaultModel } from '../provider-defaults.js'
import { resolveCapability, registerProbedCapability } from '../capability-resolver.js'
import { probeOllamaCapability } from './local-probe.js'
import { resolveOllamaTarget } from '../ollama-endpoint.js'
import { warnCapabilityFallback } from '../capability-resolver.js'
import { getCapabilityStore } from '../capability-store.js'
import { loadDialectPriorClaim } from '../calibration.js'
import type { Capability } from '../capability.js'
import { emitToolCallComplete } from '../streaming-helpers.js'
import { selectAdapter } from '../adapter.js'
import { deepClone } from '../schema-utils.js'
import {
    inlineProbeCache,
    isUtilityPurpose,
    logStructuredThinkingSuppressed,
    resolveCompleteThinking,
    resolveOllamaNumPredict,
    resolveStructuredThinking,
    widenNumPredictForThinking,
} from './ollama-thinking.js'
import { resolveOllamaCallNumCtx } from './ollama-context-window.js'
import { markCutOffToolCalls, resolveStopReason } from '../params/stop-reason.js'
import { emitContentDegradations, reportContentDegradations } from '../content-parts.js'
import { OLLAMA_INPUT_MODALITIES, ollamaContentPolicy, toOllamaMessages } from './ollama-messages.js'
import { normalizeToolArguments, ollamaToolRequestFields, parseOllamaForcedToolCall, parseToolCalls, toOllamaTools, withOllamaForcedToolStream } from './ollama-tools.js'
import { ollamaSdkFetch } from './proxy-fetch.js'
import { importProviderSdk } from './load-sdk.js'

/**
 * Resolve Capability for an Ollama model with probe-on-first-use.
 *
 * Order of attempts (each takes the first hit):
 *   1. In-process cache (this Map) — instant, no I/O
 *   2. Static-table entry via resolveCapability — instant, no I/O
 *   3. Live probe of /api/show — ~50-100ms first time per model
 *   4. Conservative fallback via resolveCapability — emits warning
 *
 * Step 3 is the scaling win: any model the user has pulled gets accurate
 * capabilities without anyone editing the static table.
 */
async function resolveOllamaCapability(
    model: string,
    baseUrl: string,
    apiKey?: string
): Promise<Capability> {
    const key = `${baseUrl}::${model}`
    const cached = inlineProbeCache.get(key)
    if (cached) return cached

    // Static-table fast path — avoids the probe round-trip for hand-curated models
    const staticOrFallback = resolveCapability('ollama', model)
    if (staticOrFallback.source === 'static-table') {
        inlineProbeCache.set(key, staticOrFallback)
        return staticOrFallback
    }

    // Static path missed; try probe before settling for fallback
    const probed = await probeOllamaCapability(model, baseUrl, apiKey)
    if (probed) {
        inlineProbeCache.set(key, probed)
        // Write through to the process-wide registry so the synchronous,
        // cache-less `resolveCapability` calls elsewhere (ContextPressure
        // denominator, context budget, snapshot) see the real probed numCtx
        // instead of the 2048 fallback.
        registerProbedCapability(probed)
        return probed
    }

    // Probe failed (model not pulled, Ollama down, malformed response) — accept
    // fallback. NOW emit the one-shot warning since neither static-table nor
    // probe yielded a real capability. Without the probe-failure gate, the
    // warning misleads users when the probe later succeeds (it almost always
    // does for any model the user has actually pulled via Ollama).
    warnCapabilityFallback('ollama', model)
    inlineProbeCache.set(key, staticOrFallback)
    return staticOrFallback
}

/**
 * Resolve the exact `num_ctx` Ollama will use for a call, by precedence:
 * per-request override → explicit config override (.withModel/run) → capability
 * recommendation → config default floor. Single source of truth — used both to
 * set `options.num_ctx` on the wire AND to surface `resolvedParams.contextWindow`
 * back to callers (provider-transparency), so the two never drift.
 */
function resolveOllamaNumCtx(
    request: Parameters<typeof resolveOllamaCallNumCtx>[0] & { readonly purpose?: Parameters<typeof resolveOllamaNumPredict>[0]['purpose'] },
    config: Parameters<typeof resolveOllamaCallNumCtx>[1],
    capability: Parameters<typeof resolveOllamaCallNumCtx>[2] & { readonly tier?: string; readonly supportsThinkingMode?: boolean },
): number | undefined {
    const outputBudget = resolveOllamaNumPredict(request, config.defaultMaxTokens, undefined, capability, false)
    return resolveOllamaCallNumCtx(request, config, capability, outputBudget)
}

/**
 * The verdict of {@link deriveSupportsToolCalling}, with provenance.
 */
export interface ToolCallingClaim {
    /** The boolean to publish as `supportsToolCalling`. */
    readonly supported: boolean
    /**
     * True when `supported` is a PERMISSIVE default rather than a measured
     * verdict — the model's template emission has never been probed.
     * Consumers may down-rank certainty (e.g. telemetry, bench preflight)
     * but must NOT treat provisional claims as measured facts.
     */
    readonly provisional: boolean
    /** Human-readable why — surfaced in tests/telemetry, never silent. */
    readonly reason: string
}

/**
 * GH #243 (Wave-2 close capture, 2026-10-13): minimum `runsAveraged` a
 * calibration dialect prior needs before it may flip live routing to
 * unsupported. The S3 qwen3:4b regression (5/5 -> 0/5) was caused by a
 * 2026-05-24 prior with runsAveraged:1 whose `toolCallDialect: "none"` was
 * (a) a single-run sample AND (b) never actually measured at all — the
 * calibration-runner of that era shipped a hardcoded stub (root cause fixed
 * alongside this floor). A 1-run prior is indistinguishable from noise;
 * Review Focus #2's "unknown never strands" extends to UNKNOWN CONFIDENCE.
 * Floor = 2: the smallest N where a majority vote exists.
 */
export const DIALECT_PRIOR_CONFIDENCE_FLOOR = 2

/**
 * Derive the per-model `supportsToolCalling` claim — replacing the old
 * hardcoded `true` (Wave 2a, 2026-10-13; was `local.ts:1150`).
 *
 * Signals, in SHIPPED PRECEDENCE (GH #243 revision of the Wave-2a ordering):
 *   A. Live template evidence — `toolTemplateEmitsTokens` from the /api/show
 *      probe (W2a). Tri-state: true / false / undefined (= unmeasured).
 *   B. Calibration dialect PRIOR — only an EXPLICIT `toolCallDialect` field
 *      (GH #243: the schema default "none" is NOT a claim — absence must not
 *      strand) AND only at `runsAveraged >= DIALECT_PRIOR_CONFIDENCE_FLOOR`.
 *   C. The capability record's own dialect (probe card / static table).
 *
 * Ordering (fail-safe per Review Focus #2 — a wrong-false silently strips
 * tools from a capable model, the worse failure):
 *   1. Template NEVER MEASURED → prior honored ONLY if explicit + confident
 *      (B passes) and says none → false; otherwise `true`, PROVISIONAL.
 *      ("prior 'none' honored only when probe unavailable/uncertain AND
 *      runsAveraged >= floor" — w2c-brief/GH#243.)
 *   2. Template MEASURED with NO tool-token emission → `false`, STRICT
 *      (structural: nothing can render tools). Plugin-model templates too
 *      short to scan count as UNMEASURED (see detectToolTemplateEmission).
 *   3. Template EMITS tool tokens:
 *        - explicit confident prior "none" → `false` (measured behavioral
 *          posterior outranks structural template evidence — a template can
 *          render calls the model still cannot emit).
 *        - explicit prior "none" BELOW floor → prior DISREGARDED → permissive
 *          `true`, PROVISIONAL, reason cites the floor. ← GH #243 core fix.
 *        - else fall through to C: capability dialect "none" → `false` with
 *          reason; otherwise `true` (provisional iff no explicit prior).
 *
 * Refresh discipline: stale priors must be re-probed through the runner
 * (which now MEASURES dialect), never hand-edited — see calibrations/*.json
 * dated comments + w2-fix-report.md audit table.
 *
 * @internal exported for unit testing only.
 */
export function deriveSupportsToolCalling(capability: Capability): ToolCallingClaim {
    const emits = capability.toolTemplateEmitsTokens
    const prior = loadDialectPriorClaim(capability.model)
    const priorIsNoneClaim = prior !== undefined && prior.dialect === 'none'
    const confidentNonePrior = priorIsNoneClaim && prior.runsAveraged >= DIALECT_PRIOR_CONFIDENCE_FLOOR

    if (emits === undefined) {
        // (1) Probe unavailable/uncertain — a confident explicit prior may govern.
        if (confidentNonePrior) {
            return {
                supported: false,
                provisional: false,
                reason: 'tool-template emission unmeasured; confident dialect prior (runsAveraged >= floor) is none',
            }
        }
        return {
            supported: true,
            provisional: true,
            reason: 'tool-template emission unmeasured — permissive default',
        }
    }
    if (!emits) {
        // (2) Structural no-emission path — strict false regardless of priors.
        return {
            supported: false,
            provisional: false,
            reason: 'chat template emits no tool-call tokens (measured)',
        }
    }
    // (3) Template emits tool tokens — reconcile prior (B) then record (C).
    if (confidentNonePrior) {
        return {
            supported: false,
            provisional: false,
            reason: 'template emits tool tokens but measured dialect posterior is none',
        }
    }
    if (priorIsNoneClaim) {
        // GH #243: below-floor "none" prior is noise, not evidence — ignore.
        return {
            supported: true,
            provisional: true,
            reason: 'template emits tool tokens; dialect:none prior below confidence floor — disregarded, permissive',
        }
    }
    const dialect = prior?.dialect ?? capability.toolCallDialect
    if (dialect === 'none') {
        return {
            supported: false,
            provisional: false,
            reason: 'template emits tool tokens but capability dialect is none',
        }
    }
    return {
        supported: true,
        provisional: prior === undefined,
        reason: prior === undefined
            ? 'template emits tool tokens; no dialect posterior yet'
            : 'template emits tool tokens; dialect posterior ok',
    }
}

// ─── Tool wire (OllamaTool, toOllamaTools, parseToolCalls, forced calls): ./ollama-tools.ts ───
export { toOllamaTools } from './ollama-tools.js'

// ─── Thinking (moved to ./ollama-thinking.ts; re-exported for tests) ───
export { resolveThinking, widenNumPredictForThinking, THINKING_NUM_PREDICT_ALLOWANCE } from './ollama-thinking.js'

// ─── Error Helpers ───

/**
 * Map an Ollama SDK error to a clean, tagged LLM error.
 *
 * Delegates to the shared {@link mapProviderError} normalizer so a model-name
 * typo yields a single actionable line (`Model "X" not found locally. Run:
 * ollama pull X`) with a one-line string `cause` — never the raw SDK object,
 * whose inspection would re-print the JSON body and leak an internal stack.
 */
function ollamaError(error: unknown, model?: string): LLMErrors {
    return mapProviderError(error, 'ollama', model)
}

// ─── Timeout Resolution ───

/**
 * Cold-load-tolerant default ceiling (ms) for a single local generation.
 *
 * Deliberately far above a hosted call: a cold model load or a GPU swap under
 * contention can push one Ollama generation past two minutes (observed 2m31s
 * on a dev box, 2026-07-01, where the OLD hardcoded 120s literal killed the run
 * mid-generation). 300s gives cold/contended calls room to finish.
 */
const DEFAULT_LOCAL_TIMEOUT_MS = 300_000

/**
 * Resolve the per-call timeout (ms) for the local provider by precedence:
 * per-request override → provider config → cold-load default.
 *
 *   request.timeoutMs      — caller-supplied per-call override
 *   config.ollamaTimeoutMs — provider-wide override (OLLAMA_TIMEOUT_MS env)
 *   DEFAULT_LOCAL_TIMEOUT_MS — cold-load-tolerant floor
 *
 * `.withTimeout()` maps to the execution-engine whole-run timeout, NOT to
 * this. `.withLlmTimeout()` is the dedicated per-call builder method that
 * reaches `config.ollamaTimeoutMs` here (via `_ollamaTimeoutMs` →
 * `RuntimeOptions.ollamaTimeoutMs` → `createLLMProviderLayer`). Used by both
 * `complete()` and `stream()` — the latter applies it as a per-chunk idle
 * timeout via `Stream.timeoutFail`, since stream() has no single "whole call"
 * moment to wrap.
 */
function resolveLocalTimeoutMs(
    request: { readonly timeoutMs?: number },
    config: { readonly ollamaTimeoutMs?: number },
): number {
    // `??` only short-circuits null/undefined — a NaN (e.g. from
    // `Number(OLLAMA_TIMEOUT_MS)` on a non-numeric env value) would fall
    // through and become a 1 ms timeout. Require a finite number at each rung.
    if (Number.isFinite(request.timeoutMs)) return request.timeoutMs as number
    if (Number.isFinite(config.ollamaTimeoutMs)) return config.ollamaTimeoutMs as number
    return DEFAULT_LOCAL_TIMEOUT_MS
}

// ─── Ollama / Local Provider Layer ───

export const LocalProviderLive = Layer.effect(
    LLMService,
    Effect.gen(function* () {
        const config = yield* LLMConfig
        const { endpoint, apiKey: ollamaKey, headers: authHeaders } = resolveOllamaTarget({
            baseUrl: config.providerConfig?.baseUrl ?? config.ollamaEndpoint,
            apiKey: config.providerConfig?.apiKey, ambientApiKey: config.ollamaApiKey,
        })
        const defaultModel =
            config.defaultModel.startsWith('claude') ||
            config.defaultModel.startsWith('gpt')
                ? getProviderDefaultModel('ollama') ?? 'cogito:14b'
                : config.defaultModel

        // Lazy-import the ollama SDK (optional peer; same pattern as Gemini).
        // When an AbortSignal is supplied, inject a fetch that forwards it into
        // every underlying request. On client-side timeout (Effect interruption
        // fires the signal) the in-flight HTTP request is aborted so the Ollama
        // server stops generating instead of burning GPU on a response the
        // client already abandoned (root cause of the 2026-07-01 audit finding).
        const getClient = async (signal?: AbortSignal) => {
            const { Ollama } = await importProviderSdk('ollama', 'ollama', () => import('ollama'))
            // fetch carries the signal and routes through HTTPS_PROXY/HTTP_PROXY
            // when set (ollamaSdkFetch); undefined keeps the SDK's own fetch.
            const sdkFetch = ollamaSdkFetch(signal)
            return new Ollama({
                host: endpoint,
                ...(sdkFetch ? { fetch: sdkFetch } : {}),
                headers: authHeaders,
            })
        }

        // Forced tool calls (toolChoice "required") stream via complete(); see ./ollama-tools.ts.
        return withOllamaForcedToolStream(LLMService.of({
            complete: (request) =>
                // Effect.suspend so `startedAt` is captured at RUN time (not at
                // Effect-construction time), giving an accurate elapsed figure
                // for the timeout error.
                Effect.suspend(() => {
                    const model =
                        typeof request.model === 'string'
                            ? request.model
                            : request.model?.model ?? defaultModel
                    const timeoutMs = resolveLocalTimeoutMs(request, config)
                    const startedAt = Date.now()

                    return Effect.gen(function* () {
                    // Resolve capability up-front so we can use its tier for
                    // adapter selection (M12 Hook 1/7) and num_ctx wiring.
                    const capability = yield* Effect.tryPromise({
                        try: () =>
                            resolveOllamaCapability(model, endpoint, ollamaKey),
                        catch: () =>
                            new Error('capability resolution failed'),
                    }).pipe(
                        Effect.catchAll(() =>
                            Effect.succeed(resolveCapability('ollama', model))
                        )
                    )

                    // F7: bind num_ctx ONCE per call — used for the wire
                    // `options.num_ctx` AND `resolvedParams.contextWindow`
                    // below, so the two can never drift.
                    // Precedence: request.numCtx → config.explicitNumCtx
                    // (user override via .withModel/run) →
                    // capability.recommendedNumCtx → config.defaultNumCtx
                    // (unknown-model floor).
                    const numCtx = watchOllamaLoadedCtx(resolveOllamaNumCtx(request, config, capability), { model, endpoint, headers: authHeaders })
                    const wire = toOllamaMessages(request.messages, ollamaContentPolicy(capability))
                    yield* emitContentDegradations('ollama', model, wire.degraded)

                    const { response, think } = yield* Effect.tryPromise({
                        // `signal` fires when the fiber is interrupted (e.g. by
                        // the timeout below) — forwarding it to getClient aborts
                        // the in-flight Ollama HTTP request so the server stops
                        // generating instead of finishing a response the client
                        // has abandoned.
                        try: async (signal) => {
                            const client = await getClient(signal)

                            const msgs = [...wire.messages]
                            if (request.systemPrompt) {
                                msgs.unshift({
                                    role: 'system',
                                    content: request.systemPrompt,
                                })
                            }

                            // Utility purposes (extract/classify/verify) and forced tool calls default thinking off; main reasoning keeps config/default.
                            const think = await resolveCompleteThinking(
                                client,
                                model,
                                request, config.thinking,
                                capability
                            )

                            const response = await client.chat({
                                model,
                                messages: msgs,
                                ...(request.responseFormat === 'json' ? { format: 'json' as const } : {}), ...ollamaToolRequestFields(request),
                                stream: false,
                                ...(think !== undefined ? { think } : {}),
                                keep_alive: resolveOllamaKeepAlive(config),
                                options: {
                                    temperature:
                                        request.temperature ??
                                        config.defaultTemperature,
                                    num_predict: resolveOllamaNumPredict(
                                        request,
                                        config.defaultMaxTokens,
                                        think,
                                        capability,
                                        true,
                                    ),
                                    stop: request.stopSequences
                                        ? [...request.stopSequences]
                                        : undefined,
                                    ...(numCtx !== undefined ? { num_ctx: numCtx } : {}),
                                    // Best-effort reproducible decoding (request-seed.ts); request seed, else LLMConfig.defaultSeed; neither = no key.
                                    ...((request.seed ?? config.defaultSeed) !== undefined ? { seed: request.seed ?? config.defaultSeed } : {}),
                                    ...(request.logprobs
                                        ? { logprobs: true }
                                        : {}),
                                    ...(request.topLogprobs != null
                                        ? { top_logprobs: request.topLogprobs }
                                        : {}),
                                },
                            })
                            return { response, think }
                        },
                        catch: (error) => ollamaError(error, model),
                    })

                    // think:false but the model still reasoned: the leading block leaves the answer (thinking/leaked-reasoning.ts).
                    const leaked = think === false ? splitLeadingReasoning(response.message?.content ?? '') : undefined
                    // toolChoice "required": the JSON content IS the call (./ollama-tools.ts).
                    const forcedCall = parseOllamaForcedToolCall(request, leaked?.answer ?? response.message?.content)
                    const content = forcedCall ? '' : leaked?.answer ?? response.message?.content ?? ''
                    // Extract thinking from Ollama response (available in SDK v0.6+ for thinking models)
                    const thinkingContent =
                        (response.message as { thinking?: string } | undefined)
                            ?.thinking || leaked?.thinking

                    // M12 Hook 1/7 — give the provider adapter first crack at
                    // normalizing tool_calls from the raw response (e.g., qwen3
                    // stringified arguments). When the adapter declines or no
                    // calibration is registered, fall back to the default
                    // Ollama-shaped parser. Adapter selection is per-request
                    // because (model, tier) varies per CompletionRequest.
                    const { adapter: providerAdapter } = selectAdapter(
                        { supportsToolCalling: true },
                        capability.tier,
                        model
                    )
                    const adapterParsed = providerAdapter.parseToolCalls?.(
                        response,
                        model
                    )
                    const toolCalls = forcedCall ? [forcedCall] : adapterParsed && adapterParsed.length > 0
                        ? adapterParsed.map((tc, i) => ({
                              id: `ollama-tc-${Date.now()}-${i}`,
                              name: tc.name,
                              input: tc.arguments,
                          }))
                        : parseToolCalls(
                              response.message?.tool_calls as
                                  | Array<{
                                        function: {
                                            name: string
                                            arguments: unknown
                                        }
                                    }>
                                  | undefined
                          )

                    const hasToolCalls = toolCalls && toolCalls.length > 0

                    // Extract logprobs from Ollama response if present (./ollama-call-facts.ts).
                    const logprobs = ollamaLogprobs((response as { logprobs?: unknown }).logprobs)
                    const stopReason = resolveStopReason(response.done_reason, 'ollama', hasToolCalls === true)
                    const thinkingSuppressed = thinkingOffOutcome(think, thinkingContent !== undefined, stopReason === 'max_tokens')

                    return {
                        content,
                        // Shared rule (params/stop-reason.ts): done_reason
                        // "length" wins over tool calls, then tool calls
                        // mean tool_use, then the done_reason table.
                        stopReason,
                        // Usage + load/prefill/decode timings: ./ollama-call-facts.ts.
                        usage: ollamaUsage(response, model, config.pricingRegistry),
                        ...withOllamaTimings(response),
                        model: response.model ?? model,
                        toolCalls: markCutOffToolCalls(toolCalls, stopReason),
                        ...(thinkingContent
                            ? { thinking: thinkingContent }
                            : {}),
                        ...(logprobs ? { logprobs } : {}),
                        // Provider transparency: the exact context window used, and whether think:false took effect.
                        ...withOllamaResolvedParams(numCtx, thinkingSuppressed),
                    } satisfies CompletionResponse
                }).pipe((effect) =>
                    withRetryAndTimeout(effect, {
                        timeoutMs,
                        onTimeout: () => {
                            const elapsedMs = Date.now() - startedAt
                            return new LLMTimeoutError({
                                message:
                                    `Local LLM request for model "${model}" timed out after ` +
                                    `${elapsedMs}ms (limit ${timeoutMs}ms). The model may be ` +
                                    `cold-loading or the GPU is contended — warm it first (a ` +
                                    `single call to load it), raise the timeout via ` +
                                    `request.timeoutMs / OLLAMA_TIMEOUT_MS, or reduce contention.`,
                                provider: 'ollama',
                                timeoutMs,
                                model,
                                elapsedMs,
                            })
                        },
                    }),
                )
                }),

            stream: (request) =>
                Effect.gen(function* () {
                    const model =
                        typeof request.model === 'string'
                            ? request.model
                            : request.model?.model ?? defaultModel
                    // Per-chunk idle timeout (mirrors complete()'s whole-call
                    // Effect.timeout, but measured as a gap between emissions
                    // — the right shape for a stream, since a cold-load hang
                    // before the first token and a stall mid-generation both
                    // need to trip it, not just a total wall-clock ceiling).
                    // Previously unset on this path: .withLlmTimeout()/
                    // OLLAMA_TIMEOUT_MS reached only complete(), leaving
                    // stream() (the kernel's actual call path) unbounded — a
                    // cold-load or contended GPU could hang a run forever
                    // with no way to configure it away.
                    //
                    // Implemented as a manual `setTimeout`, NOT `Stream.
                    // timeoutFail` — `Stream.timeoutFail` wrapping this
                    // `Stream.async` reproducibly triggered an unrelated,
                    // silently-recovered Effect internal defect (`Cause.Fail`
                    // with `Option.none()` as the failure, logged every
                    // "Fiber terminated with an unhandled error" once per
                    // iteration) on every real run, bisected via `rax
                    // diagnose` + a `git worktree` A/B test against the
                    // pre-`Stream.timeoutFail` commit (0 occurrences without
                    // it, 10 with it on the exact same task/model; moving it
                    // to wrap the retry-inner stream instead of the outer one
                    // made it worse, not better — an Effect Stream/library
                    // interaction, not a call-site ordering bug). The manual
                    // timer reuses the SAME abort/suppress machinery this
                    // producer already has for interruption, so it carries no
                    // new failure mode.
                    const timeoutMs = resolveLocalTimeoutMs(request, config)
                    const startedAt = Date.now()

                    return retryStreamBeforeFirstEmission(Stream.async<StreamEvent, LLMErrors>((emit) => {
                        // Track the abortable iterator so stream interruption
                        // (consumer cancels / scope closes) tears down the
                        // in-flight Ollama request instead of leaving the server
                        // generating. `aborted` suppresses the post-abort
                        // AbortError from surfacing as a spurious stream failure.
                        let ollamaStream: { abort: () => void } | undefined
                        let aborted = false
                        const abortController = new AbortController()
                        let idleTimer: ReturnType<typeof setTimeout> | undefined
                        const clearIdleTimer = () => {
                            if (idleTimer !== undefined) clearTimeout(idleTimer)
                            idleTimer = undefined
                        }
                        const resetIdleTimer = () => {
                            clearIdleTimer()
                            idleTimer = setTimeout(() => {
                                aborted = true
                                abortController.abort()
                                ollamaStream?.abort()
                                emit.fail(
                                    new LLMTimeoutError({
                                        message:
                                            `Local LLM request for model "${model}" timed out after ` +
                                            `${Date.now() - startedAt}ms (limit ${timeoutMs}ms). The model may be ` +
                                            `cold-loading or the GPU is contended — warm it first (a ` +
                                            `single call to load it), raise the timeout via ` +
                                            `request.timeoutMs / OLLAMA_TIMEOUT_MS, or reduce contention.`,
                                        provider: 'ollama',
                                        timeoutMs,
                                        model,
                                        elapsedMs: Date.now() - startedAt,
                                    }),
                                )
                            }, timeoutMs)
                        }
                        const doStream = async () => {
                            try {
                                const client = await getClient(
                                    abortController.signal
                                )

                                // Wave 2a: resolve capability BEFORE thinking so
                                // supportsThinkingMode comes off the store-backed
                                // probe record instead of a second /api/show call.
                                const wantLogprobs = request.logprobs ?? false
                                // Phase 1 S2.4 — probe-aware capability (see complete() path)
                                const capability =
                                    await resolveOllamaCapability(model, endpoint, ollamaKey)
                                const numCtx = watchOllamaLoadedCtx(resolveOllamaNumCtx(request, config, capability), { model, endpoint, headers: authHeaders })
                                // Inside async: no caller fiber, so report on stderr (same channel as tool-schema-repaired).
                                const wire = toOllamaMessages(request.messages, ollamaContentPolicy(capability))
                                reportContentDegradations('ollama', model, wire.degraded)
                                const msgs = [...wire.messages]
                                if (request.systemPrompt) {
                                    msgs.unshift({ role: 'system', content: request.systemPrompt })
                                }

                                const think = await resolveCompleteThinking(
                                    client,
                                    model,
                                    request, config.thinking,
                                    capability
                                )

                                // M12 Hook 1/7 — adapter selection for the
                                // streaming tool-call normalization site.
                                const { adapter: streamAdapter } =
                                    selectAdapter(
                                        { supportsToolCalling: true },
                                        capability.tier,
                                        model
                                    )

                                const stream = await client.chat({
                                    model,
                                    messages: msgs,
                                    tools: toOllamaTools(request.tools),
                                    stream: true,
                                    ...(think !== undefined ? { think } : {}),
                                    keep_alive: resolveOllamaKeepAlive(config),
                                    options: {
                                        temperature:
                                            request.temperature ??
                                            config.defaultTemperature,
                                        // Hard cap, unwidened: Ollama counts thinking against num_predict and the
                                        // kernel think budget already reserves room for it (H3 2026-11-05: +6000
                                        // let qwen3:4b stream 13,200 tokens against maxTokens 7,200).
                                        num_predict: resolveOllamaNumPredict(
                                            request, config.defaultMaxTokens,
                                            think, capability, false,
                                        ),
                                        // done_reason "length" at the cap maps to stopReason max_tokens.
                                        ...(numCtx !== undefined ? { num_ctx: numCtx } : {}),
                                        // Best-effort reproducible decoding (request-seed.ts); request seed, else LLMConfig.defaultSeed; neither = no key.
                                        ...((request.seed ?? config.defaultSeed) !== undefined ? { seed: request.seed ?? config.defaultSeed } : {}),
                                        ...(wantLogprobs
                                            ? { logprobs: true }
                                            : {}),
                                    },
                                })
                                ollamaStream = stream
                                resetIdleTimer()

                                // Wave 1.2 — thinking channel gate. Reuses the
                                // SAME capability seam the complete()/budget
                                // paths use (`think` from resolveThinking +
                                // capability.supportsThinkingMode from the
                                // probe already resolved above) — no second
                                // probe, no new capability machinery. qwen3-
                                // family models think BY DEFAULT even when the
                                // `think` param is omitted (see
                                // widenNumPredictForThinking), so the gate
                                // opens for explicit opt-in OR a capable
                                // model; incapable models emit zero
                                // thinking_delta regardless of chunk shape.
                                // think:false is sent only to capable models, so the gate stays open to report reasoning that still arrives.
                                const thinkingStreamActive =
                                    think !== undefined ||
                                    capability.supportsThinkingMode === true

                                let fullContent = ''
                                let fullThinking = ''
                                let callFacts: OllamaCallFacts = {}
                                let doneEmitted = false
                                const accumulatedLogprobs: TokenLogprob[] = []
                                const accumulatedToolCalls: ToolCall[] = []
                                // think:false: hold answer text until a leading reasoning block is ruled in or out.
                                const splitter = think === false ? makeLeadingReasoningSplitter() : undefined
                                const release = (part: { thinking?: string; text?: string }) => {
                                    if (part.thinking) { fullThinking += part.thinking; emit.single({ type: 'thinking_delta', thinking: part.thinking }) }
                                    if (part.text) { fullContent += part.text; emit.single({ type: 'text_delta', text: part.text }) }
                                }
                                const finishStream = (doneReason?: string) => {
                                    doneEmitted = true
                                    if (splitter) release(splitter.finish())
                                    const hasToolCalls = accumulatedToolCalls.length > 0
                                    const stopReason = resolveStopReason(doneReason, 'ollama', hasToolCalls)
                                    const thinkingSuppressed = thinkingOffOutcome(think, fullThinking.length > 0, stopReason === 'max_tokens')
                                    emit.single({
                                        type: 'content_complete',
                                        content: fullContent,
                                        ...(fullThinking.length > 0
                                            ? { thinking: fullThinking }
                                            : {}),
                                        stopReason,
                                    })
                                    if (accumulatedLogprobs.length > 0) {
                                        emit.single({
                                            type: 'logprobs',
                                            logprobs: accumulatedLogprobs,
                                        })
                                    }
                                    emit.single({
                                        type: 'usage',
                                        usage: ollamaUsage(callFacts, model, config.pricingRegistry),
                                        ...withOllamaTimings(callFacts),
                                        // Provider transparency: exact context window used this call (F7: single numCtx binding).
                                        ...withOllamaResolvedParams(numCtx, thinkingSuppressed),
                                    })
                                    clearIdleTimer()
                                    aborted = true
                                    abortController.abort()
                                    emit.end()
                                }

                                for await (const chunk of stream) {
                                    resetIdleTimer()
                                    callFacts = mergeOllamaCallFacts(callFacts, chunk)

                                    // Wave 1.2 — accumulate + emit thinking in
                                    // the SAME pass as content. Ollama surfaces
                                    // reasoning chunks on `message.thinking`;
                                    // the SDK types lag the wire, so mirror
                                    // complete()'s cast (:522-525).
                                    if (thinkingStreamActive) {
                                        const thinkingChunk =
                                            (
                                                chunk.message as
                                                    | { thinking?: string }
                                                    | undefined
                                            )?.thinking
                                        if (thinkingChunk) {
                                            fullThinking += thinkingChunk
                                            emit.single({
                                                type: 'thinking_delta',
                                                thinking: thinkingChunk,
                                            })
                                        }
                                    }

                                    if (chunk.message?.content) {
                                        release(splitter ? splitter.push(chunk.message.content) : { text: chunk.message.content })
                                    }

                                    // Handle tool calls in stream chunks (native function calling).
                                    // M12 Hook 1/7 — give the adapter first
                                    // crack at normalization (e.g., qwen3
                                    // stringified args). When the adapter
                                    // declines, fall through to default Ollama
                                    // shape extraction.
                                    if (
                                        chunk.message?.tool_calls &&
                                        Array.isArray(chunk.message.tool_calls)
                                    ) {
                                        const rawToolCalls = chunk.message
                                            .tool_calls as Array<{
                                            function: {
                                                name: string
                                                arguments: unknown
                                            }
                                        }>
                                        // Synthesize a response-shaped wrapper
                                        // so the adapter sees the same shape it
                                        // sees in complete().
                                        const adapterNormalized =
                                            streamAdapter.parseToolCalls?.(
                                                { message: chunk.message },
                                                model
                                            )
                                        if (adapterNormalized) {
                                            for (const tc of adapterNormalized) {
                                                const toolCall: ToolCall = {
                                                    id: `ollama-tc-${Date.now()}-${
                                                        accumulatedToolCalls.length
                                                    }`,
                                                    name: tc.name,
                                                    input: tc.arguments,
                                                }
                                                accumulatedToolCalls.push(
                                                    toolCall
                                                )
                                                emitToolCallComplete(
                                                    emit,
                                                    toolCall.id,
                                                    toolCall.name,
                                                    tc.arguments
                                                )
                                            }
                                        } else {
                                            for (const tc of rawToolCalls) {
                                                const toolCall: ToolCall = {
                                                    id: `ollama-tc-${Date.now()}-${
                                                        accumulatedToolCalls.length
                                                    }`,
                                                    name: tc.function.name,
                                                    input: normalizeToolArguments(tc.function.arguments),
                                                }
                                                accumulatedToolCalls.push(
                                                    toolCall
                                                )
                                                emitToolCallComplete(
                                                    emit,
                                                    toolCall.id,
                                                    toolCall.name,
                                                    toolCall.input
                                                )
                                            }
                                        }
                                    }

                                    // Accumulate per-chunk logprobs when available
                                    // Ollama SDK types lag the runtime API — logprobs + done_reason
                                    // exist on the wire but not in the TS definitions.
                                    const chunkExt = chunk as unknown as Record<string, unknown>
                                    if (wantLogprobs) {
                                        accumulatedLogprobs.push(...(ollamaLogprobs(chunkExt.logprobs) ?? []))
                                    }

                                    if (chunk.done) {
                                        finishStream((chunkExt.done_reason as string | undefined) ?? callFacts.done_reason)
                                        break
                                    }
                                }
                                // Emit content_complete and accumulated usage if stream closes without done:true.
                                if (!doneEmitted && !aborted) {
                                    finishStream(callFacts.done_reason)
                                }
                            } catch (error) {
                                clearIdleTimer()
                                // Suppress the AbortError that `abort()` raises
                                // on interruption — it is not a real failure.
                                // Also suppresses the abort error our OWN idle
                                // timer's `ollamaStream?.abort()` provokes,
                                // since it already emitted the richer
                                // LLMTimeoutError itself.
                                if (!aborted) {
                                    aborted = true
                                    abortController.abort()
                                    ollamaStream?.abort()
                                    emit.fail(ollamaError(error, model))
                                }
                            }
                        }
                        // Cover SDK setup and the initial request, not only
                        // idle gaps after client.chat() has returned a stream.
                        resetIdleTimer()
                        void doStream()
                        // Finalizer: run on stream interruption/scope close.
                        return Effect.sync(() => {
                            clearIdleTimer()
                            aborted = true
                            abortController.abort()
                            ollamaStream?.abort()
                        })
                    }))
                }),

            completeStructured: (request) =>
                Effect.gen(function* () {
                    const jsonSchema = JSONSchema.make(
                        request.outputSchema
                    )
                    const schemaObj = deepClone<Record<string, unknown>>(jsonSchema)
                    const schemaStr = JSON.stringify(schemaObj, null, 2)

                    // Build Ollama-native format constraint.
                    // Ollama SDK ≥0.5 supports format: { type: "object", properties: ... }
                    // for schema-enforced JSON output (GBNF grammar under the hood).
                    // Fall back to format: "json" if the schema doesn't have properties.
                    const ollamaFormat: 'json' | Record<string, unknown> =
                        schemaObj &&
                        typeof schemaObj === 'object' &&
                        schemaObj.properties
                            ? (schemaObj as Record<string, unknown>)
                            : 'json'

                    const model =
                        typeof request.model === 'string'
                            ? request.model
                            : request.model?.model ?? defaultModel

                    return yield* runStructuredParseWithRetry({
                        outputSchema: request.outputSchema,
                        schemaStr,
                        maxRetries: request.maxParseRetries ?? 2,
                        runAttempt: ({ attempt, lastError }) =>
                            Effect.gen(function* () {
                        const llmMsgs: readonly LLMMessage[] = (
                            attempt === 0
                                ? [
                                      ...request.messages,
                                      {
                                          role: 'user' as const,
                                          content: `\nRespond with ONLY valid JSON matching this schema:\n${schemaStr}\n\nNo markdown, no code fences, just raw JSON.`,
                                      },
                                  ]
                                : [
                                      ...request.messages,
                                      {
                                          role: 'user' as const,
                                          content: `\nRespond with ONLY valid JSON matching this schema:\n${schemaStr}\n\nNo markdown, no code fences, just raw JSON.`,
                                      },
                                      {
                                          role: 'assistant' as const,
                                          content: String(lastError),
                                      },
                                      {
                                          role: 'user' as const,
                                          content: `That response was not valid JSON. The parse error was: ${String(
                                              lastError
                                          )}. Please try again with valid JSON only.`,
                                      },
                                  ]
                        )

                        // Phase 1 S2.4 — probe-aware capability (see complete() path)
                        const capability = yield* Effect.tryPromise({
                            try: () => resolveOllamaCapability(model, endpoint),
                            catch: () =>
                                new Error('capability resolution failed'),
                        }).pipe(
                            Effect.catchAll(() =>
                                Effect.succeed(
                                    resolveCapability('ollama', model)
                                )
                            )
                        )
                        const numCtx = watchOllamaLoadedCtx(resolveOllamaNumCtx(request, config, capability), { model, endpoint, headers: authHeaders })
                        const wire = toOllamaMessages(llmMsgs, ollamaContentPolicy(capability))
                        yield* emitContentDegradations('ollama', model, wire.degraded)
                        const msgs = [...wire.messages]
                        if (request.systemPrompt) {
                            msgs.unshift({ role: 'system', content: request.systemPrompt })
                        }

                        // Thinking defaults OFF for structured output (H3 2026-11-06); see resolveStructuredThinking.
                        const want = request.thinking ?? (isUtilityPurpose(request.purpose) ? false : config.thinking)
                        const { response, think, numPredict } = yield* Effect.tryPromise({
                            try: async () => {
                                const client = await getClient()
                                const think = await resolveStructuredThinking(client, model, want, capability)
                                const numPredict = widenNumPredictForThinking(request.maxTokens ?? config.defaultMaxTokens, think, capability)
                                const response = await client.chat({
                                    model,
                                    messages: msgs,
                                    stream: false,
                                    format: ollamaFormat,
                                    ...(think !== undefined ? { think } : {}),
                                    keep_alive: resolveOllamaKeepAlive(config),
                                    options: {
                                        temperature:
                                            request.temperature ??
                                            config.defaultTemperature,
                                        num_predict: numPredict,
                                        ...(numCtx !== undefined ? { num_ctx: numCtx } : {}),
                                        // Best-effort reproducible decoding (request-seed.ts); request seed, else LLMConfig.defaultSeed; neither = no key.
                                        ...((request.seed ?? config.defaultSeed) !== undefined ? { seed: request.seed ?? config.defaultSeed } : {}),
                                    },
                                })
                                return { response, think, numPredict }
                            },
                            catch: (error) => ollamaError(error, model),
                        })
                        yield* logStructuredThinkingSuppressed(model, want, think, numPredict)
                        return ollamaStructuredAttempt(response, think, model, config.pricingRegistry)
                            }),
                    })
                }),

            embed: (texts, model) =>
                Effect.tryPromise({
                    try: async () => {
                        const client = await getClient()
                        const embeddingModel =
                            model ??
                            config.embeddingConfig.model ??
                            'nomic-embed-text'

                        const response = await client.embed({
                            model: embeddingModel,
                            input: [...texts],
                        })

                        return response.embeddings
                    },
                    catch: (error) =>
                        ollamaError(
                            error,
                            model ??
                                config.embeddingConfig.model ??
                                'nomic-embed-text'
                        ),
                }),

            countTokens: (messages) =>
                Effect.gen(function* () {
                    // W2c (plan 2.3): feed the Capability registry's
                    // tokenizerFamily into the shared estimator so the
                    // measured llama-family dense correction applies to
                    // local models. Sync lookup (static-table / probed
                    // registry / store); an unprobed model resolves to the
                    // conservative fallback whose family is "unknown" ⇒
                    // factor 1.0 = legacy behavior.
                    const family = resolveCapability(
                        'ollama',
                        defaultModel,
                    ).tokenizerFamily
                    return yield* estimateTokenCount(messages, family)
                }),

            getModelConfig: () =>
                Effect.succeed({
                    provider: 'ollama' as const,
                    model: defaultModel,
                }),

            getStructuredOutputCapabilities: () =>
                Effect.succeed({
                    nativeJsonMode: true,
                    jsonSchemaEnforcement: true,
                    prefillSupport: false,
                    grammarConstraints: true,
                }),

            capabilities: () =>
                // Wave 2a — derived, not constant. `deriveSupportsToolCalling`
                // encodes the fail-safe ordering (unmeasured → permissive
                // provisional; measured-no-emission → strict false). Prefer
                // the store's cross-process probe row over a static-table/
                // fallback resolver hit so a prior process's template
                // measurement is not lost; a live-probed registry hit (source
                // "probe") always wins. Effect.sync (not succeed) because the
                // derivation reads the store/calibration files.
                Effect.sync(() => {
                    const fromResolver = resolveCapability('ollama', defaultModel)
                    const cap =
                        fromResolver.source === 'static-table' ||
                        fromResolver.source === 'fallback'
                            ? (getCapabilityStore().loadCapability(
                              'ollama',
                              defaultModel,
                              endpoint,
                          ) ?? fromResolver)
                            : fromResolver
                    const claim = deriveSupportsToolCalling(cap)
                    return {
                        supportsToolCalling: claim.supported,
                        supportsStreaming: true,
                        supportsStructuredOutput: true,
                        supportsLogprobs: false,
                        inputModalities: OLLAMA_INPUT_MODALITIES,
                    } satisfies ProviderCapabilities
                }),
        }))
    })
)

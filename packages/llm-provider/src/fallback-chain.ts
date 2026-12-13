import { Cause, Context, Effect, Layer, Option, Schema, Stream } from "effect";
import { EventBus, runTaskId } from "@reactive-agents/core";
import { currentRunContext, getRunSlot, runSlot } from "@reactive-agents/core/internal/run-scope";
import { QUOTA_EXHAUSTED } from "./error-class.js";
import type { LLMErrorClass } from "./error-class.js";
import {
  LLMProviderFallbackExhaustedError,
  UnknownProviderError,
  type LLMErrors,
  type ProviderFallbackAttempt,
} from "./errors.js";
import { LLMService } from "./llm-service.js";
import { LLM_PROVIDER_NAMES, type LLMProviderName } from "./provider-layer-select.js";
import type { PricingRegistry } from "./price-book/schema.js";
import type { AiSdkLanguageModel } from "./providers/ai-sdk-messages.js";
import type { CircuitBreakerConfig } from "./retry.js";
import { createLLMProviderLayer, type ProviderModelParams } from "./runtime.js";
import type { TestTurn } from "./testing.js";
import type {
  CompletionRequest,
  LLMProvider,
  ModelConfig,
  StreamEvent,
  StructuredCompletionRequest,
} from "./types.js";

// ─── Schemas & Types ───

/**
 * JSON-safe declarative specification for one entry in a provider/model
 * fallback priority chain.
 */
export const ProviderFallbackEntrySchema = Schema.Struct({
  /** Provider name (built-in provider layer name or `"test"`). */
  provider: Schema.String,
  /** Optional model identifier override for this entry. */
  model: Schema.optional(Schema.String),
  /** Optional custom base URL override (e.g. OpenAI-compatible proxy or Ollama host). */
  baseUrl: Schema.optional(Schema.String),
  /** Optional sampling temperature override for this entry. */
  temperature: Schema.optional(Schema.Number),
  /** Optional max output tokens override for this entry. */
  maxTokens: Schema.optional(Schema.Number),
  /** Optional context window override for this entry (Ollama / local models). */
  numCtx: Schema.optional(Schema.Number),
  /** Optional thinking mode override for this entry. */
  thinking: Schema.optional(Schema.Boolean),
  /** Optional Anthropic prompt-cache TTL (`"5m"` or `"1h"`). */
  cacheTtl: Schema.optional(Schema.Literal("5m", "1h")),
});

/** Declarative provider/model entry in a fallback chain. */
export type ProviderFallbackEntry = typeof ProviderFallbackEntrySchema.Type;

/**
 * Programmatic entry accepted by {@link withProviderFallback}.
 * Extends {@link ProviderFallbackEntry} with secrets, Vercel AI SDK model
 * instances, test scenarios, or pre-built Effect `LLMService` / `Layer`
 * targets.
 */
export type ProviderFallbackTarget = ProviderFallbackEntry & {
  /** Optional API key override for this entry (never serialized to config JSON). */
  readonly apiKey?: string;
  /** Optional custom HTTP headers for this entry (never serialized to config JSON). */
  readonly headers?: Readonly<Record<string, string>>;
  /** `"ai-sdk"` only: Vercel AI SDK language model instance. */
  readonly languageModel?: AiSdkLanguageModel;
  /** `"test"` only: deterministic test turns for this fallback target. */
  readonly testScenario?: TestTurn[];
  /** Pre-built LLMService instance (bypasses `createLLMProviderLayer`). */
  readonly service?: Context.Tag.Service<LLMService>;
  /** Pre-built LLMService layer (bypasses `createLLMProviderLayer`). */
  readonly layer?: Layer.Layer<LLMService, UnknownProviderError, never>;
};

/**
 * Structured record emitted when the fallback chain fails over from one
 * provider/model entry to the next.
 */
export const ProviderFallbackTransitionSchema = Schema.Struct({
  fromProvider: Schema.String,
  fromModel: Schema.optional(Schema.String),
  toProvider: Schema.String,
  toModel: Schema.optional(Schema.String),
  reason: Schema.String,
  attemptNumber: Schema.Number,
  quotaExhausted: Schema.Boolean,
});

/** Record of a single failover transition between provider/model entries. */
export type ProviderFallbackTransition = typeof ProviderFallbackTransitionSchema.Type;

/**
 * Policy options controlling which LLM errors trigger failover to the next
 * provider/model entry in the chain.
 */
export interface FallbackEligibilityOptions {
  /**
   * When true, also fail over on HTTP 401/403 authentication errors.
   * Defaults to `false` so misconfigured credentials are not silently masked.
   */
  readonly failoverOnAuth?: boolean;
  /**
   * When true, fail over on any `LLMErrors` value (including 4xx validation or
   * parse errors). Defaults to `false`.
   */
  readonly failoverOnAllErrors?: boolean;
  /**
   * Custom predicate overriding default eligibility when supplied.
   * Return `true` to fail over to the next provider, `false` to fail fast.
   */
  readonly shouldFailover?: (error: LLMErrors) => boolean;
}

/**
 * Options for {@link withProviderFallback} and {@link makeProviderFallbackService}.
 */
export interface ProviderFallbackOptions extends FallbackEligibilityOptions {
  /** Optional observer invoked whenever a failover transition occurs. */
  readonly onFallback?: (
    transition: ProviderFallbackTransition,
  ) => Effect.Effect<void, never> | void;
  /** Circuit breaker setting passed to declaratively built provider layers. */
  readonly circuitBreaker?: Partial<CircuitBreakerConfig> | false;
  /** Pricing registry passed to declaratively built provider layers. */
  readonly pricingRegistry?: PricingRegistry;
  /** Shared default model params inherited by declarative entries unless overridden. */
  readonly defaults?: ProviderModelParams;
  /** Explicit EventBus override (falls back to ambient `EventBus` via `Effect.serviceOption`). */
  readonly eventBus?: Context.Tag.Service<EventBus>;
}

/** A resolved entry with a live `LLMService` handle. */
export interface ResolvedFallbackTarget {
  readonly provider: string;
  readonly model?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly cacheTtl?: "5m" | "1h";
  readonly service: Context.Tag.Service<LLMService>;
}

// ─── Error Classification Predicates ───

const CIRCUIT_BREAKER_OPEN_PATTERN = /circuit breaker open/i;

const ELIGIBLE_ERROR_CLASSES: ReadonlySet<LLMErrorClass> = new Set<LLMErrorClass>([
  "rate_limit",
  "quota",
  "provider_5xx",
  "network",
  "timeout",
]);

/**
 * Determine whether an LLM error indicates account quota or credit exhaustion.
 *
 * Matches structural `errorClass === "quota"`, nested exhausted fallback chains
 * whose attempts all hit quota, HTTP 402 Payment Required, and the canonical
 * provider quota-exhaustion message patterns from `error-class.ts`.
 *
 * @param error - The tagged LLM error to inspect
 * @returns `true` if the failure represents quota/credit exhaustion
 */
export function isQuotaExhaustedError(error: LLMErrors): boolean {
  if (error._tag === "LLMProviderFallbackExhaustedError") {
    return error.quotaExhausted;
  }
  if ("errorClass" in error && error.errorClass === "quota") {
    return true;
  }
  if ("status" in error && error.status === 402) {
    return true;
  }
  return QUOTA_EXHAUSTED.test(error.message);
}

/**
 * Determine whether an LLM error was fast-failed by an open circuit breaker.
 *
 * @param error - The tagged LLM error to inspect
 * @returns `true` if the circuit breaker is open
 */
export function isCircuitBreakerOpenError(error: LLMErrors): boolean {
  if (error._tag !== "LLMError") return false;
  return (
    error.circuitBreakerOpen === true ||
    CIRCUIT_BREAKER_OPEN_PATTERN.test(error.message)
  );
}

/**
 * Determine whether a failed call should fail over to the next provider/model
 * entry in the fallback chain.
 *
 * By default, fails over ONLY on availability, rate-limit, quota, timeout, and
 * circuit-breaker-open errors — never masking caller/auth/validation bugs
 * (401/403 auth, 400 invalid params/tool schemas, 404 model not found, context
 * overflow, or schema parse errors) unless explicitly configured.
 *
 * @param error - The tagged LLM error returned by the current provider
 * @param options - Optional eligibility overrides
 * @returns `true` if the chain should try the next provider/model
 */
export function isFallbackEligibleError(
  error: LLMErrors,
  options?: FallbackEligibilityOptions,
): boolean {
  if (options?.shouldFailover) {
    return options.shouldFailover(error);
  }
  if (options?.failoverOnAllErrors === true) {
    return true;
  }

  if (isQuotaExhaustedError(error) || isCircuitBreakerOpenError(error)) {
    return true;
  }

  if (error._tag === "LLMTimeoutError") {
    return true;
  }

  if (error._tag === "LLMProviderFallbackExhaustedError") {
    return error.errorClass === undefined
      ? true
      : ELIGIBLE_ERROR_CLASSES.has(error.errorClass);
  }

  if (
    error._tag === "LLMContextOverflowError" ||
    error._tag === "LLMParseError" ||
    error._tag === "LLMMalformedOutputError"
  ) {
    return false;
  }

  const errorClass = "errorClass" in error ? error.errorClass : undefined;
  if (errorClass !== undefined) {
    if (errorClass === "auth") {
      return options?.failoverOnAuth === true;
    }
    if (ELIGIBLE_ERROR_CLASSES.has(errorClass)) {
      return true;
    }
    if (errorClass !== "unknown") {
      return false;
    }
  }

  if (error._tag === "LLMRateLimitError") {
    return true;
  }

  const status = "status" in error ? error.status : undefined;
  if (
    typeof status === "number" &&
    (status === 429 || status === 408 || status >= 500)
  ) {
    return true;
  }

  return "retryable" in error && error.retryable === true;
}

/**
 * Compute a concise, deterministic reason label for observability and
 * `ProviderFallbackActivated` events.
 *
 * @param error - The tagged LLM error that triggered failover
 * @returns Short machine-readable reason string
 */
export function fallbackReasonFor(error: LLMErrors): string {
  if (isQuotaExhaustedError(error)) return "quota_exhausted";
  if (isCircuitBreakerOpenError(error)) return "circuit_breaker_open";
  if ("errorClass" in error && error.errorClass !== undefined && error.errorClass !== "unknown") {
    return error.errorClass;
  }
  if (error._tag === "LLMRateLimitError") return "rate_limit";
  return "provider_error";
}

/**
 * Walk a thrown/wrapped error chain (`cause`, `_originalTaggedError`, Effect
 * `FiberFailure` / `Cause` envelopes) to locate an underlying
 * {@link LLMProviderFallbackExhaustedError}, if present.
 *
 * Useful at high-level boundaries such as `agent.run()` where runtime/kernel
 * errors wrap the provider failure.
 *
 * @param error - Any caught error or Effect failure value
 * @returns The underlying `LLMProviderFallbackExhaustedError`, or `undefined`
 */
export function findProviderFallbackExhaustedError(
  error: unknown,
): LLMProviderFallbackExhaustedError | undefined {
  const visited = new Set<unknown>();
  const stack: unknown[] = [error];

  while (stack.length > 0 && visited.size < 32) {
    const current = stack.pop();
    if (current === null || current === undefined || typeof current !== "object") {
      continue;
    }
    if (visited.has(current)) continue;
    visited.add(current);

    if (
      (current as { readonly _tag?: unknown })._tag === "LLMProviderFallbackExhaustedError"
    ) {
      return current as LLMProviderFallbackExhaustedError;
    }

    const record = current as Record<string | symbol, unknown>;
    const fiberCause = record[Symbol.for("effect/Runtime/FiberFailure/Cause")];
    if (fiberCause !== undefined) stack.push(fiberCause);
    if (record._originalTaggedError !== undefined) stack.push(record._originalTaggedError);
    if (record.cause !== undefined) stack.push(record.cause);
    if (record.error !== undefined) stack.push(record.error);
    if (record.defect !== undefined) stack.push(record.defect);
    if (record.left !== undefined) stack.push(record.left);
    if (record.right !== undefined) stack.push(record.right);
  }

  return undefined;
}

// ─── Internal Helpers ───

const VALID_LLM_PROVIDER_SET = new Set<string>([
  "anthropic",
  "openai",
  "ollama",
  "gemini",
  "litellm",
  "groq",
  "xai",
  "ai-sdk",
  "bedrock",
  "custom",
]);

const toLLMProviderTag = (name: string): LLMProvider =>
  VALID_LLM_PROVIDER_SET.has(name) ? (name as LLMProvider) : "custom";

const isModelConfigProvider = (
  name: string,
): name is ModelConfig["provider"] =>
  name === "test" || VALID_LLM_PROVIDER_SET.has(name);

const isContentStreamEvent = (event: StreamEvent): boolean => {
  switch (event.type) {
    case "text_delta":
      return event.text.length > 0;
    case "thinking_delta":
      return event.thinking.length > 0;
    case "tool_use_start":
    case "tool_use_delta":
    case "content_complete":
      return true;
    case "usage":
    case "logprobs":
    case "error":
      return false;
  }
};

/**
 * Adapt a request's model/sampling fields when routing to entry `index`.
 *
 * When failing over to a backup entry (`index > 0`):
 * - If the entry declares a `model`, set `request.model` to that model so the
 *   backup provider never receives the primary provider's model ID.
 * - If the entry omits `model` and targets a different provider than the
 *   primary, strip `request.model` so the backup uses its own default model.
 */
function scopeRequestForEntry<R extends CompletionRequest>(
  request: R,
  entry: ResolvedFallbackTarget,
  index: number,
  primaryProvider: string,
): R {
  if (index === 0) {
    if (request.model !== undefined || entry.model === undefined) {
      return request;
    }
    return {
      ...request,
      model: {
        provider: isModelConfigProvider(entry.provider) ? entry.provider : "custom",
        model: entry.model,
        ...(entry.cacheTtl !== undefined ? { cacheTtl: entry.cacheTtl } : {}),
      },
    };
  }

  const nextModel: ModelConfig | string | undefined =
    entry.model !== undefined
      ? {
          provider: isModelConfigProvider(entry.provider) ? entry.provider : "custom",
          model: entry.model,
          ...(entry.cacheTtl !== undefined ? { cacheTtl: entry.cacheTtl } : {}),
        }
      : entry.provider !== primaryProvider
        ? undefined
        : request.model;

  return {
    ...request,
    model: nextModel,
    ...(entry.temperature !== undefined ? { temperature: entry.temperature } : {}),
    ...(entry.maxTokens !== undefined ? { maxTokens: entry.maxTokens } : {}),
  };
}

function buildExhaustedError(
  attempts: readonly ProviderFallbackAttempt[],
): LLMProviderFallbackExhaustedError {
  const last = attempts[attempts.length - 1]!;
  const quotaExhaustedProviders = attempts
    .filter((a) => a.quotaExhausted)
    .map((a) => a.provider);
  const allQuotaExhausted =
    attempts.length > 0 && attempts.every((a) => a.quotaExhausted);

  let shortestRetryAfterMs: number | undefined;
  for (const a of attempts) {
    if (a.error._tag === "LLMRateLimitError" && !a.quotaExhausted) {
      shortestRetryAfterMs =
        shortestRetryAfterMs === undefined
          ? a.error.retryAfterMs
          : Math.min(shortestRetryAfterMs, a.error.retryAfterMs);
    } else if (
      a.error._tag === "LLMProviderFallbackExhaustedError" &&
      a.error.retryAfterMs !== undefined &&
      !a.quotaExhausted
    ) {
      shortestRetryAfterMs =
        shortestRetryAfterMs === undefined
          ? a.error.retryAfterMs
          : Math.min(shortestRetryAfterMs, a.error.retryAfterMs);
    }
  }

  const summary = attempts
    .map((a) => `${a.provider}${a.model ? `/${a.model}` : ""}(${a.reason})`)
    .join(" -> ");

  const lastErrorClass =
    "errorClass" in last.error ? last.error.errorClass : undefined;
  const lastRetryable =
    "retryable" in last.error ? last.error.retryable : undefined;
  const lastStatus = "status" in last.error ? last.error.status : undefined;

  return new LLMProviderFallbackExhaustedError({
    message: allQuotaExhausted
      ? `All ${attempts.length} providers in fallback chain exhausted quota: ${summary}`
      : `All ${attempts.length} providers in fallback chain failed: ${summary}`,
    provider: toLLMProviderTag(last.provider),
    attempts,
    quotaExhausted: allQuotaExhausted,
    quotaExhaustedProviders,
    lastError: last.error,
    ...(shortestRetryAfterMs !== undefined ? { retryAfterMs: shortestRetryAfterMs } : {}),
    errorClass: allQuotaExhausted ? "quota" : lastErrorClass,
    retryable: allQuotaExhausted ? false : lastRetryable,
    ...(lastStatus !== undefined ? { status: lastStatus } : {}),
  });
}

/** Mutable per-run holder for the last exhausted fallback error. */
export interface FallbackExhaustedBox {
  current: LLMProviderFallbackExhaustedError | null;
}

/**
 * Per-run slot (`core/internal/run-scope`) capturing the last
 * {@link LLMProviderFallbackExhaustedError} raised inside the active run.
 *
 * Resets on every new run and child run automatically via `withRunScope` so
 * typed exhaustion details (`quotaExhausted`, `quotaExhaustedProviders`,
 * `attempts`) survive intermediate string-formatted kernel error paths with
 * zero cross-run leakage.
 */
export const lastFallbackExhaustedSlot = runSlot<FallbackExhaustedBox>(
  "llm-provider/lastFallbackExhausted",
  { child: "reset", fresh: () => ({ current: null }) },
);

const recordLastFallbackExhausted = (
  value: LLMProviderFallbackExhaustedError | null,
): Effect.Effect<void, never> =>
  currentRunContext.pipe(
    Effect.flatMap((rc) =>
      rc === null
        ? Effect.void
        : getRunSlot(lastFallbackExhaustedSlot).pipe(
            Effect.tap((box) =>
              Effect.sync(() => {
                box.current = value;
              }),
            ),
            Effect.asVoid,
          ),
    ),
  );

// ─── Service Constructor ───

/**
 * Construct a fallback-capable {@link LLMService} over an ordered list of
 * resolved provider/model entries.
 *
 * Automatically fails over on eligible errors for `complete()`, `stream()`
 * (strictly before the first emitted content token), `completeStructured()`,
 * and `embed()`, emitting `ProviderFallbackActivated` on `EventBus` (when
 * available) and invoking `options.onFallback`.
 *
 * @param entries - Ordered provider/model entries (highest priority first)
 * @param options - Eligibility policy and observability hooks
 * @returns Effect producing the composite `LLMService`
 */
export const makeProviderFallbackService = (
  entries: readonly ResolvedFallbackTarget[],
  options?: ProviderFallbackOptions,
): Effect.Effect<Context.Tag.Service<LLMService>, never, never> =>
  Effect.gen(function* () {
    const ambientBusOpt = yield* Effect.serviceOption(EventBus);
    const eventBus =
      options?.eventBus ??
      (Option.isSome(ambientBusOpt) ? ambientBusOpt.value : undefined);

    const primary = entries[0]!;
    const primaryProvider = primary.provider;

    const resolveTaskId = (request?: CompletionRequest): Effect.Effect<string, never> =>
      Effect.gen(function* () {
        if (request?.traceContext?.taskId) return request.traceContext.taskId;
        const rc = yield* currentRunContext;
        return rc !== null ? runTaskId(rc) : "llm-fallback";
      });

    const emitTransition = (
      transition: ProviderFallbackTransition,
      request?: CompletionRequest,
    ): Effect.Effect<void, never> =>
      Effect.gen(function* () {
        if (eventBus !== undefined) {
          const taskId = yield* resolveTaskId(request);
          yield* eventBus
            .publish({
              _tag: "ProviderFallbackActivated",
              taskId,
              fromProvider: transition.fromProvider,
              toProvider: transition.toProvider,
              reason: transition.reason,
              attemptNumber: transition.attemptNumber,
            })
            .pipe(Effect.catchAll(() => Effect.void));
        }

        if (options?.onFallback) {
          const cbResult = options.onFallback(transition);
          if (Effect.isEffect(cbResult)) {
            yield* cbResult.pipe(Effect.catchAll(() => Effect.void));
          }
        }
      });

    const runWithFailover = <A>(
      request: CompletionRequest | undefined,
      invoke: (entry: ResolvedFallbackTarget, index: number) => Effect.Effect<A, LLMErrors>,
    ): Effect.Effect<A, LLMErrors> =>
      Effect.gen(function* () {
        const attempts: ProviderFallbackAttempt[] = [];

        for (let index = 0; index < entries.length; index++) {
          const entry = entries[index]!;
          const exit = yield* Effect.exit(invoke(entry, index));
          if (exit._tag === "Success") {
            yield* recordLastFallbackExhausted(null);
            return exit.value;
          }

          const failureOpt = Cause.failureOption(exit.cause);
          if (Option.isNone(failureOpt)) {
            return yield* Effect.failCause(exit.cause);
          }

          const error = failureOpt.value;
          if (!isFallbackEligibleError(error, options)) {
            return yield* Effect.fail(error);
          }

          const reason = fallbackReasonFor(error);
          const quotaExhausted = isQuotaExhaustedError(error);
          attempts.push({
            provider: entry.provider,
            ...(entry.model !== undefined ? { model: entry.model } : {}),
            attempt: index + 1,
            error,
            reason,
            quotaExhausted,
          });

          const next = entries[index + 1];
          if (next !== undefined) {
            yield* emitTransition(
              {
                fromProvider: entry.provider,
                ...(entry.model !== undefined ? { fromModel: entry.model } : {}),
                toProvider: next.provider,
                ...(next.model !== undefined ? { toModel: next.model } : {}),
                reason,
                attemptNumber: index + 1,
                quotaExhausted,
              },
              request,
            );
            continue;
          }

          const exhausted = buildExhaustedError(attempts);
          yield* recordLastFallbackExhausted(exhausted);
          return yield* Effect.fail(exhausted);
        }

        const exhausted = buildExhaustedError(attempts);
        yield* recordLastFallbackExhausted(exhausted);
        return yield* Effect.fail(exhausted);
      });

    const runStreamFromIndex = (
      request: CompletionRequest,
      index: number,
      priorAttempts: readonly ProviderFallbackAttempt[],
    ): Stream.Stream<StreamEvent, LLMErrors> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const entry = entries[index]!;
          const scopedReq = scopeRequestForEntry(request, entry, index, primaryProvider);
          let emittedContent = false;

          const handleError = (
            error: LLMErrors,
          ): Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, never> =>
            Effect.gen(function* () {
              if (!isFallbackEligibleError(error, options)) {
                return Stream.fail(error);
              }

              const reason = fallbackReasonFor(error);
              const quotaExhausted = isQuotaExhaustedError(error);
              const nextAttempts: readonly ProviderFallbackAttempt[] = [
                ...priorAttempts,
                {
                  provider: entry.provider,
                  ...(entry.model !== undefined ? { model: entry.model } : {}),
                  attempt: index + 1,
                  error,
                  reason,
                  quotaExhausted,
                },
              ];

              const next = entries[index + 1];
              if (next !== undefined) {
                yield* emitTransition(
                  {
                    fromProvider: entry.provider,
                    ...(entry.model !== undefined ? { fromModel: entry.model } : {}),
                    toProvider: next.provider,
                    ...(next.model !== undefined ? { toModel: next.model } : {}),
                    reason,
                    attemptNumber: index + 1,
                    quotaExhausted,
                  },
                  request,
                );
                return runStreamFromIndex(request, index + 1, nextAttempts);
              }

              const exhausted = buildExhaustedError(nextAttempts);
              yield* recordLastFallbackExhausted(exhausted);
              return Stream.fail(exhausted);
            });

          const openExit = yield* Effect.exit(entry.service.stream(scopedReq));
          if (openExit._tag === "Failure") {
            const failureOpt = Cause.failureOption(openExit.cause);
            if (Option.isNone(failureOpt)) {
              return Stream.failCause(openExit.cause);
            }
            return yield* handleError(failureOpt.value);
          }

          return openExit.value.pipe(
            Stream.tap((event) =>
              Effect.gen(function* () {
                if (isContentStreamEvent(event)) {
                  emittedContent = true;
                  yield* recordLastFallbackExhausted(null);
                }
              }),
            ),
            Stream.catchAll((error) => {
              if (emittedContent) {
                // Mid-stream failure: never fail over or corrupt partial output.
                return Stream.fail(error);
              }
              return Stream.unwrap(handleError(error));
            }),
          );
        }),
      );

    return LLMService.of({
      complete: (request) =>
        runWithFailover(request, (entry, index) =>
          entry.service.complete(
            scopeRequestForEntry(request, entry, index, primaryProvider),
          ),
        ),

      stream: (request) => Effect.succeed(runStreamFromIndex(request, 0, [])),

      completeStructured: <A>(request: StructuredCompletionRequest<A>) =>
        runWithFailover(request, (entry, index) =>
          entry.service.completeStructured(
            scopeRequestForEntry(request, entry, index, primaryProvider),
          ),
        ),

      embed: (texts, model) =>
        runWithFailover(undefined, (entry) => entry.service.embed(texts, model)),

      countTokens: (messages) => primary.service.countTokens(messages),
      getModelConfig: () => primary.service.getModelConfig(),
      getStructuredOutputCapabilities: () =>
        primary.service.getStructuredOutputCapabilities(),
      capabilities: () => primary.service.capabilities(),
    });
  });

// ─── Composable Layer Factory ───

function resolveTargetLayer(
  target: ProviderFallbackTarget,
  options?: ProviderFallbackOptions,
): Layer.Layer<LLMService, UnknownProviderError, never> {
  if (target.service !== undefined) {
    return Layer.succeed(LLMService, target.service);
  }
  if (target.layer !== undefined) {
    return target.layer;
  }

  const mergedParams: ProviderModelParams = {
    ...(options?.defaults ?? {}),
    ...(target.thinking !== undefined ? { thinking: target.thinking } : {}),
    ...(target.temperature !== undefined ? { temperature: target.temperature } : {}),
    ...(target.maxTokens !== undefined ? { maxTokens: target.maxTokens } : {}),
    ...(target.numCtx !== undefined ? { numCtx: target.numCtx } : {}),
    ...(target.cacheTtl !== undefined ? { cacheTtl: target.cacheTtl } : {}),
    ...(target.baseUrl !== undefined ? { baseUrl: target.baseUrl } : {}),
    ...(target.apiKey !== undefined ? { apiKey: target.apiKey } : {}),
    ...(target.headers !== undefined ? { headers: target.headers } : {}),
    ...(target.languageModel !== undefined ? { languageModel: target.languageModel } : {}),
  };

  return createLLMProviderLayer(
    target.provider as LLMProviderName,
    target.testScenario,
    target.model,
    mergedParams,
    options?.circuitBreaker,
    options?.pricingRegistry,
  ) as Layer.Layer<LLMService, UnknownProviderError, never>;
}

/**
 * Create a composable `LLMService` Layer that fails over across an ordered
 * priority chain of provider/model entries.
 *
 * Each entry may be a declarative `{ provider, model?, apiKey?, baseUrl?, ... }`
 * config (built via {@link createLLMProviderLayer}) or carry a pre-built
 * `service` / `layer` (allowing seamless composition with existing layers or
 * test doubles).
 *
 * When `EventBus` is provided to the resulting layer, every failover transition
 * publishes a `ProviderFallbackActivated` event. If all entries fail with
 * eligible errors, calls fail with {@link LLMProviderFallbackExhaustedError}
 * carrying per-attempt diagnostics and explicit `quotaExhausted` state.
 *
 * @param entries - Ordered provider/model targets (highest priority first)
 * @param options - Failover policy, observability callbacks, and layer defaults
 * @returns Effect Layer providing `LLMService`
 */
export const withProviderFallback = (
  entries: readonly ProviderFallbackTarget[],
  options?: ProviderFallbackOptions,
): Layer.Layer<LLMService, UnknownProviderError, never> => {
  if (entries.length === 0) {
    return Layer.fail(
      new UnknownProviderError({
        message: "withProviderFallback requires at least one provider entry.",
        provider: "",
        validProviders: LLM_PROVIDER_NAMES,
      }),
    );
  }

  return Layer.effect(
    LLMService,
    Effect.gen(function* () {
      const resolved = yield* Effect.all(
        entries.map((entry) =>
          LLMService.pipe(
            Effect.provide(resolveTargetLayer(entry, options)),
            Effect.map(
              (service): ResolvedFallbackTarget => ({
                provider: entry.provider,
                ...(entry.model !== undefined ? { model: entry.model } : {}),
                ...(entry.temperature !== undefined ? { temperature: entry.temperature } : {}),
                ...(entry.maxTokens !== undefined ? { maxTokens: entry.maxTokens } : {}),
                ...(entry.cacheTtl !== undefined ? { cacheTtl: entry.cacheTtl } : {}),
                service,
              }),
            ),
          ),
        ),
        { concurrency: "unbounded" },
      );

      return yield* makeProviderFallbackService(resolved, options);
    }),
  );
};

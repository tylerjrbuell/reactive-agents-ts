import { Effect, Layer, Option, Stream } from "effect";
import type { EventBus } from "@reactive-agents/core";
import {
  LLMService,
  findProviderFallbackExhaustedError,
  isQuotaExhaustedError,
  withProviderFallback,
  type LLMErrors,
  type ProviderFallbackOptions,
  type ProviderFallbackTarget,
  type ProviderFallbackTransition,
  type ProviderModelParams,
} from "@reactive-agents/llm-provider";
import {
  BotLifecycleHooks,
  invokeOnQuotaExhaustedHook,
  type OnQuotaExhaustedHook,
  type QuotaExhaustedContext,
} from "./services/bot-lifecycle-hooks.js";
import type { RuntimeOptions } from "./runtime-types.js";

const isSamePrimaryEntry = (
  entry: ProviderFallbackTarget,
  primaryProvider: string,
  primaryModel: string | undefined,
): boolean =>
  entry.provider === primaryProvider &&
  (entry.model === undefined || entry.model === primaryModel) &&
  entry.service === undefined &&
  entry.layer === undefined &&
  entry.languageModel === undefined &&
  entry.testScenario === undefined &&
  entry.apiKey === undefined &&
  entry.baseUrl === undefined &&
  entry.headers === undefined;

function notifyQuotaExhausted(
  handler: OnQuotaExhaustedHook | undefined,
  ctx: QuotaExhaustedContext,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (handler !== undefined) {
      yield* invokeOnQuotaExhaustedHook(handler, ctx);
    }
    const hooksOpt = yield* Effect.serviceOption(BotLifecycleHooks);
    if (Option.isSome(hooksOpt)) {
      yield* hooksOpt.value.runOnQuotaExhausted(ctx);
    }
  });
}

function buildExhaustionContext(
  error: LLMErrors,
): QuotaExhaustedContext | undefined {
  const exhausted = findProviderFallbackExhaustedError(error);
  if (exhausted !== undefined) {
    return {
      provider: exhausted.provider,
      allProvidersExhausted: true,
      quotaExhausted: exhausted.quotaExhausted,
      attempts: exhausted.attempts.length,
      reason: exhausted.message,
      timestamp: Date.now(),
    };
  }
  if (isQuotaExhaustedError(error)) {
    const provider =
      "provider" in error && typeof error.provider === "string"
        ? error.provider
        : "unknown";
    return {
      provider,
      allProvidersExhausted: true,
      quotaExhausted: true,
      attempts: 1,
      reason: error.message,
      timestamp: Date.now(),
    };
  }
  return undefined;
}

/**
 * Wrap an `LLMService` layer so that any `LLMProviderFallbackExhaustedError` or
 * quota-exhausted `LLMErrors` across `complete`, `stream`, `completeStructured`,
 * and `embed` notifies `handler` (if provided) and ambient `BotLifecycleHooks`
 * before re-failing with the original error unchanged.
 *
 * @param llmLayer - Underlying `LLMService` layer to wrap
 * @param handler - Optional standalone {@link OnQuotaExhaustedHook}
 * @returns Wrapped `LLMService` layer
 */
export function withQuotaExhaustedHook(
  llmLayer: Layer.Layer<LLMService>,
  handler?: OnQuotaExhaustedHook,
): Layer.Layer<LLMService> {
  return Layer.effect(
    LLMService,
    Effect.gen(function* () {
      const inner = yield* LLMService;

      const observeError = (error: LLMErrors): Effect.Effect<void, never> => {
        const ctx = buildExhaustionContext(error);
        return ctx !== undefined
          ? notifyQuotaExhausted(handler, ctx)
          : Effect.void;
      };

      return {
        ...inner,
        complete: (request) =>
          inner.complete(request).pipe(Effect.tapError(observeError)),
        stream: (request) =>
          inner.stream(request).pipe(
            Effect.tapError(observeError),
            Effect.map((s) => s.pipe(Stream.tapError(observeError))),
          ),
        completeStructured: (request) =>
          inner.completeStructured(request).pipe(Effect.tapError(observeError)),
        embed: (texts, model) =>
          inner.embed(texts, model).pipe(Effect.tapError(observeError)),
      };
    }),
  ).pipe(Layer.provide(llmLayer));
}

/**
 * Build `effectiveLlmLayer`: when `options.fallbackConfig` declares either a
 * typed provider/model `chain` or a legacy `providers` cascade, wrap the
 * primary LLM layer using `@reactive-agents/llm-provider`'s unified
 * {@link withProviderFallback} combinator.
 *
 * When `eventBusLayer` is provided, every failover transition publishes
 * `ProviderFallbackActivated` onto the runtime's `EventBus` across `complete()`,
 * `stream()` (before first content token), `completeStructured()`, and `embed()`.
 */
export function buildEffectiveLlmLayer(
  options: RuntimeOptions,
  llmLayer: Layer.Layer<LLMService>,
  eventBusLayer?: Layer.Layer<EventBus>,
): Layer.Layer<LLMService> {
  const cfg = options.fallbackConfig;
  if (!cfg) {
    return llmLayer;
  }

  const primaryProvider = options.provider ?? "test";
  const primaryModel = options.model;
  const primaryExplicit =
    options.providerExplicit === true ||
    options.testScenario !== undefined ||
    options.providerConfig?.model !== undefined;

  const sharedDefaults: ProviderModelParams = {
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.numCtx !== undefined ? { numCtx: options.numCtx } : {}),
    ...(options.ollamaTimeoutMs !== undefined
      ? { ollamaTimeoutMs: options.ollamaTimeoutMs }
      : {}),
  };

  let targets: ProviderFallbackTarget[] = [];

  if (cfg.chain && cfg.chain.length > 0) {
    if (primaryExplicit) {
      const first = cfg.chain[0]!;
      if (isSamePrimaryEntry(first, primaryProvider, primaryModel)) {
        if (cfg.chain.length <= 1) {
          return cfg.onQuotaExhausted !== undefined
            ? withQuotaExhaustedHook(llmLayer, cfg.onQuotaExhausted)
            : llmLayer;
        }
        targets = [
          {
            provider: primaryProvider,
            ...(primaryModel !== undefined ? { model: primaryModel } : {}),
            layer: llmLayer as Layer.Layer<LLMService, never, never>,
          },
          ...cfg.chain.slice(1),
        ];
      } else {
        targets = [
          {
            provider: primaryProvider,
            ...(primaryModel !== undefined ? { model: primaryModel } : {}),
            layer: llmLayer as Layer.Layer<LLMService, never, never>,
          },
          ...cfg.chain,
        ];
      }
    } else {
      targets = [...cfg.chain];
    }
  } else if ((cfg.providers?.length ?? 0) > 1) {
    const fallbackProviders = cfg.providers!.slice(1);
    targets = [
      {
        provider: primaryProvider,
        ...(primaryModel !== undefined ? { model: primaryModel } : {}),
        layer: llmLayer as Layer.Layer<LLMService, never, never>,
      },
      ...fallbackProviders.map((provider): ProviderFallbackTarget => ({ provider })),
    ];
  } else {
    return cfg.onQuotaExhausted !== undefined
      ? withQuotaExhaustedHook(llmLayer, cfg.onQuotaExhausted)
      : llmLayer;
  }

  const composedOnFallback = (
    transition: ProviderFallbackTransition,
  ): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      if (transition.quotaExhausted) {
        yield* notifyQuotaExhausted(cfg.onQuotaExhausted, {
          provider: transition.fromProvider,
          ...(transition.fromModel !== undefined
            ? { model: transition.fromModel }
            : {}),
          allProvidersExhausted: false,
          quotaExhausted: true,
          attempts: transition.attemptNumber,
          reason: transition.reason,
          timestamp: Date.now(),
        });
      }
      if (cfg.onFallback !== undefined) {
        const res = cfg.onFallback(transition);
        if (Effect.isEffect(res)) {
          yield* res;
        }
      }
    });

  const fallbackOptions: ProviderFallbackOptions = {
    ...(cfg.failoverOnAuth !== undefined ? { failoverOnAuth: cfg.failoverOnAuth } : {}),
    ...(cfg.failoverOnAllErrors !== undefined
      ? { failoverOnAllErrors: cfg.failoverOnAllErrors }
      : {}),
    ...(cfg.shouldFailover !== undefined ? { shouldFailover: cfg.shouldFailover } : {}),
    onFallback: composedOnFallback,
    circuitBreaker: options.circuitBreakerConfig,
    pricingRegistry: options.pricingRegistry,
    defaults: sharedDefaults,
  };

  const fallbackLayer = withProviderFallback(targets, fallbackOptions);
  const wiredLayer =
    eventBusLayer !== undefined
      ? fallbackLayer.pipe(Layer.provide(eventBusLayer))
      : fallbackLayer;

  return withQuotaExhaustedHook(
    wiredLayer as Layer.Layer<LLMService>,
    cfg.onQuotaExhausted,
  );
}

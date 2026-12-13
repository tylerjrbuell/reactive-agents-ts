import { Layer } from "effect";
import type { EventBus } from "@reactive-agents/core";
import {
  LLMService,
  withProviderFallback,
  type ProviderFallbackOptions,
  type ProviderFallbackTarget,
  type ProviderModelParams,
} from "@reactive-agents/llm-provider";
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
          return llmLayer;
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
    return llmLayer;
  }

  const fallbackOptions: ProviderFallbackOptions = {
    ...(cfg.failoverOnAuth !== undefined ? { failoverOnAuth: cfg.failoverOnAuth } : {}),
    ...(cfg.failoverOnAllErrors !== undefined
      ? { failoverOnAllErrors: cfg.failoverOnAllErrors }
      : {}),
    ...(cfg.shouldFailover !== undefined ? { shouldFailover: cfg.shouldFailover } : {}),
    ...(cfg.onFallback !== undefined ? { onFallback: cfg.onFallback } : {}),
    circuitBreaker: options.circuitBreakerConfig,
    pricingRegistry: options.pricingRegistry,
    defaults: sharedDefaults,
  };

  const fallbackLayer = withProviderFallback(targets, fallbackOptions);
  const wiredLayer =
    eventBusLayer !== undefined
      ? fallbackLayer.pipe(Layer.provide(eventBusLayer))
      : fallbackLayer;

  return wiredLayer as Layer.Layer<LLMService>;
}

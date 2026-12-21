/**
 * bot-runtime.ts — Unified Bot Runtime Service Quad Layer (Item 217).
 *
 * Composes `BotLifecycleHooks`, `WaitService`, `BotSendService`, and
 * `StimulusPipelineService` into one Effect Layer so callers (including Cortex
 * and bot hosts) wire the four services together cleanly with consistent
 * dependency resolution instead of assembling each layer manually.
 */
import { Effect, Layer } from "effect";
import {
  BotLifecycleHooks,
  BotLifecycleHooksLive,
  type BotLifecycleHooksConfig,
} from "./bot-lifecycle-hooks.js";
import {
  BotSendService,
  BotSendServiceLive,
  makeBotSendService,
  type BotSendServiceOptions,
} from "./bot-send.js";
import type { RunStoreService } from "./run-store.js";
import {
  StimulusPipelineLive,
  StimulusPipelineService,
} from "./stimulus-pipeline.js";
import { WaitService, WaitServiceLive } from "./wait-service.js";

/** Union of all services provided by the unified Bot Runtime Layer. */
export type BotRuntimeServices =
  | BotLifecycleHooks
  | WaitService
  | BotSendService
  | StimulusPipelineService;

/** Configuration options accepted by {@link createBotRuntimeLayer}. */
export interface BotRuntimeLayerOptions {
  /** Optional lifecycle hook callbacks (`preWake`, `onStuck`, `onQuotaExhausted`, `onEscalate`). */
  readonly hooks?: BotLifecycleHooksConfig;
  /** Optional `BotSendService` configuration (explicit `botSend.hooks` overrides the layer hooks). */
  readonly botSend?: BotSendServiceOptions;
}

/**
 * Build a unified Effect Layer providing all four Bot Runtime services:
 * {@link BotLifecycleHooks}, {@link WaitService}, {@link BotSendService}, and
 * {@link StimulusPipelineService}.
 *
 * Unless `options.botSend.hooks` is explicitly supplied, `BotSendService` is
 * wired to the layer's `BotLifecycleHooks` instance so `send()` applies the
 * configured `preWake` hooks even when executed without `BotLifecycleHooks`
 * separately in context. Both `WaitService` and `StimulusPipelineService` share
 * the ambient {@link RunStoreService}.
 *
 * @param options - Optional lifecycle hook and cross-bot messaging configuration
 * @returns Effect Layer providing {@link BotRuntimeServices} requiring `RunStoreService`
 */
export function createBotRuntimeLayer(
  options?: BotRuntimeLayerOptions,
): Layer.Layer<BotRuntimeServices, never, RunStoreService> {
  const hooksLayer = BotLifecycleHooksLive(options?.hooks);

  const sendLayer: Layer.Layer<BotSendService> =
    options?.botSend?.hooks !== undefined
      ? BotSendServiceLive(options.botSend)
      : Layer.effect(
          BotSendService,
          Effect.gen(function* () {
            const hooks = yield* BotLifecycleHooks;
            return yield* makeBotSendService({ ...options?.botSend, hooks });
          }),
        ).pipe(Layer.provide(hooksLayer));

  return Layer.mergeAll(
    hooksLayer,
    sendLayer,
    WaitServiceLive,
    StimulusPipelineLive,
  );
}

/**
 * Default unified Bot Runtime Effect Layer providing {@link BotLifecycleHooks},
 * {@link WaitService}, {@link BotSendService}, and {@link StimulusPipelineService}
 * backed by the ambient {@link RunStoreService}.
 */
export const BotRuntimeLive: Layer.Layer<
  BotRuntimeServices,
  never,
  RunStoreService
> = createBotRuntimeLayer();

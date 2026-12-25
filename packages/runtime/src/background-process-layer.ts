/**
 * Runtime wiring for {@link BackgroundProcessService}. Connects process
 * lifecycle events to the runtime `EventBus` and, when `WaitService` is
 * present, resolves a wait registered under `process.completed:<processId>`
 * when that process exits. The framework registers no such wait itself, so by
 * default a process exit wakes no one.
 */
import { Effect, Layer, Option } from "effect";
import { EventBus } from "@reactive-agents/core";
import {
  BackgroundProcessService,
  makeBackgroundProcessService,
  type BackgroundProcessExitCallback,
  type BackgroundProcessServiceOptions,
} from "@reactive-agents/tools";
import { WaitService, type WaitServiceApi } from "./services/wait-service.js";

/** Prefix for durable wait dedup keys awakened on background process exit. */
export const PROCESS_COMPLETED_EVENT_PREFIX = "process.completed:";

/**
 * Build an `onExit` callback that delivers `process.completed:<processId>` to
 * {@link WaitServiceApi.deliverEvent}. Missing waits (`WaitNotFoundError`) and
 * validation errors are swallowed cleanly because most background commands have
 * no durable waiter registered.
 */
export const createWaitServiceExitCallback = (
  waitService: WaitServiceApi,
): BackgroundProcessExitCallback => (event) =>
  waitService
    .deliverEvent({
      dedupKey: `${PROCESS_COMPLETED_EVENT_PREFIX}${event.processId}`,
      payload: event,
    })
    .pipe(
      Effect.asVoid,
      Effect.catchAll(() => Effect.void),
    );

/**
 * Scoped runtime Layer providing {@link BackgroundProcessService} wired to
 * `EventBus` and `WaitService` when present in context.
 */
export const makeRuntimeBackgroundProcessLayer = (
  overrides?: Omit<BackgroundProcessServiceOptions, "eventBus" | "onExit">,
): Layer.Layer<BackgroundProcessService> =>
  Layer.scoped(
    BackgroundProcessService,
    Effect.gen(function* () {
      const eventBusOpt = yield* Effect.serviceOption(EventBus);
      const waitServiceOpt = yield* Effect.serviceOption(WaitService);
      return yield* makeBackgroundProcessService({
        ...overrides,
        ...(Option.isSome(eventBusOpt) ? { eventBus: eventBusOpt.value } : {}),
        ...(Option.isSome(waitServiceOpt)
          ? { onExit: createWaitServiceExitCallback(waitServiceOpt.value) }
          : {}),
      });
    }),
  );

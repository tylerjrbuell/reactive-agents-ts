import { Cause, Context, Duration, Effect, FiberSet, Layer, Option } from "effect";
import { emitErrorSwallowed, errorTag } from "./error-swallowed.js";

/**
 * Background work registry (GH #382).
 *
 * **Background work** is work a run starts but does not wait for, so the
 * answer returns first: the memory flush of a moderate run (lifecycle phase
 * memory-flush) and the kernel learn capability's per-iteration write. It used
 * to be started with a bare `Effect.forkDaemon` that nothing joined, so
 * `agent.dispose()` could close the memory layer under work still in flight
 * and the loss was silent.
 *
 * This registry is per agent runtime (not per run): every piece of
 * background work is registered here, and the registry's layer joins it
 * (bounded by a time limit) when the runtime's layers close. A failure in
 * background work is reported as an `ErrorSwallowed` event, never thrown.
 *
 * @module
 */

/** Site id used for the `ErrorSwallowed` event emitted when a join times out. */
const AWAIT_ALL_SITE = "core/services/background-work.ts:awaitAll";

/**
 * Default time limit, in milliseconds, for joining background work when the
 * registry's layer closes (and for `awaitAll()` without an argument).
 */
export const DEFAULT_BACKGROUND_JOIN_TIMEOUT_MS = 30_000;

/**
 * Outcome of joining the registered background work.
 *
 * @property timedOut — `true` when the time limit passed before all work
 *   finished; the remaining work was then interrupted.
 * @property interrupted — number of pieces of work interrupted because the
 *   time limit passed; `0` when `timedOut` is `false`.
 */
export interface BackgroundWorkJoinResult {
  readonly timedOut: boolean;
  readonly interrupted: number;
}

/**
 * Service shape of the `BackgroundWork` registry.
 *
 * @property fork — Start `work` as background work and register it. Returns
 *   at once; the work outlives the calling fiber (daemon semantics) and
 *   inherits the caller's context (so an `EventBus` in the caller's context
 *   receives its failure events). `site` identifies the caller, formatted
 *   like an `ErrorSwallowed` site (`<package>/<file>:<symbol-or-line>`); it
 *   is the `site` of the `ErrorSwallowed` event published if the work fails
 *   or dies. An interrupt is not reported. Finished work leaves the registry
 *   by itself. Work forked after the registry's layer has closed is
 *   interrupted at once and never runs.
 * @property size — Number of pieces of background work still running.
 * @property awaitAll — Wait until no background work is running, bounded by
 *   `timeoutMs` (default: the layer's `joinTimeoutMs`). On timeout, interrupt
 *   what remains, publish `ErrorSwallowed` with tag `BackgroundWorkTimeout`
 *   (site `core/services/background-work.ts:awaitAll`) to the `EventBus` in
 *   the caller's context, if any, and return `{ timedOut: true, interrupted }`.
 *   Never fails. Work forked while `awaitAll` waits is joined too.
 */
export interface BackgroundWorkService {
  readonly fork: (site: string, work: Effect.Effect<unknown, never>) => Effect.Effect<void>;
  readonly size: Effect.Effect<number>;
  readonly awaitAll: (timeoutMs?: number) => Effect.Effect<BackgroundWorkJoinResult>;
}

/**
 * Registry of the agent runtime's background work. Provide it with
 * `BackgroundWorkLive` or `makeBackgroundWorkLayer(...)`; start work through
 * `forkBackground(site, work)`, which falls back to an unjoined daemon when
 * the registry is absent.
 */
export class BackgroundWork extends Context.Tag("BackgroundWork")<
  BackgroundWork,
  BackgroundWorkService
>() {}

/**
 * Wrap background work so its fiber never fails: an interrupt-only cause is
 * ignored; any other failure or defect is published as `ErrorSwallowed` with
 * the given `site`.
 *
 * The work is made interruptible: a fork inherits the caller's interruption
 * flag, so work started from an uninterruptible region (a finalizer, an
 * `ensuring` block) could otherwise never be interrupted, and a join timeout
 * would wait on it forever. Regions the work marks uninterruptible itself
 * still finish before the interrupt lands.
 */
const guardBackgroundWork = (
  site: string,
  work: Effect.Effect<unknown, never>,
): Effect.Effect<void> =>
  work.pipe(
    Effect.asVoid,
    Effect.catchAllCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.void
        : emitErrorSwallowed({
            site,
            tag: errorTag(Cause.squash(cause)),
            message: Cause.pretty(cause),
          }),
    ),
    Effect.interruptible,
  );

/**
 * Build a `BackgroundWork` layer.
 *
 * The layer is scoped to the runtime that builds it. When that scope closes,
 * it first joins the registered work with `awaitAll(joinTimeoutMs)`, then
 * interrupts anything still left. Build it after (on top of) the layers the
 * work uses, such as memory, so it is released before them: for example
 * `makeBackgroundWorkLayer().pipe(Layer.provideMerge(MemoryLive))`.
 *
 * The timeout event of the closing join goes to the `EventBus` visible while
 * the layer was built (none, unless the layer is given one).
 *
 * @param options.joinTimeoutMs — time limit in milliseconds for joining work
 *   on close and for `awaitAll()` without an argument. Absent:
 *   `DEFAULT_BACKGROUND_JOIN_TIMEOUT_MS` (30 000).
 */
export const makeBackgroundWorkLayer = (options?: {
  readonly joinTimeoutMs?: number;
}): Layer.Layer<BackgroundWork> =>
  Layer.scoped(
    BackgroundWork,
    Effect.gen(function* () {
      const joinTimeoutMs = options?.joinTimeoutMs ?? DEFAULT_BACKGROUND_JOIN_TIMEOUT_MS;
      // Order matters: scope finalizers run last-in, first-out. The set is
      // made first (its release interrupts every fiber) and the join
      // finalizer is added second, so the join runs before the interrupt.
      const set = yield* FiberSet.make<void, never>();

      const awaitAll = (timeoutMs?: number): Effect.Effect<BackgroundWorkJoinResult> => {
        const limitMs = timeoutMs ?? joinTimeoutMs;
        // `interruptible` lets the timeout stop the wait even when awaitAll
        // runs inside an uninterruptible region, such as the layer finalizer
        // below; without it the timeout race never ends.
        return Effect.interruptible(FiberSet.awaitEmpty(set)).pipe(
          Effect.timeoutOption(Duration.millis(limitMs)),
          Effect.flatMap((joined) =>
            Option.isSome(joined)
              ? Effect.succeed<BackgroundWorkJoinResult>({ timedOut: false, interrupted: 0 })
              : Effect.gen(function* () {
                  const interrupted = yield* FiberSet.size(set);
                  yield* FiberSet.clear(set);
                  yield* emitErrorSwallowed({
                    site: AWAIT_ALL_SITE,
                    tag: "BackgroundWorkTimeout",
                    message: `${interrupted} background work item(s) still running after ${limitMs}ms; interrupted`,
                  });
                  return { timedOut: true, interrupted };
                }),
          ),
        );
      };

      yield* Effect.addFinalizer(() => awaitAll(joinTimeoutMs));

      const service: BackgroundWorkService = {
        fork: (site, work) => FiberSet.run(set, guardBackgroundWork(site, work)).pipe(Effect.asVoid),
        size: FiberSet.size(set),
        awaitAll,
      };
      return service;
    }),
  );

/**
 * `BackgroundWork` layer with the default join time limit
 * (`DEFAULT_BACKGROUND_JOIN_TIMEOUT_MS`).
 */
export const BackgroundWorkLive: Layer.Layer<BackgroundWork> = makeBackgroundWorkLayer();

/**
 * Start `work` as background work: returns at once, and the work outlives the
 * calling fiber. Has no requirements, so any call site can use it.
 *
 * With a `BackgroundWork` registry in the context, the work is registered and
 * joined when the registry's layer closes. Without one, it is started as an
 * unjoined daemon (the behaviour before GH #382). In both cases a failure or
 * defect is published as `ErrorSwallowed` with the given `site`, and an
 * interrupt is not reported.
 *
 * @param site — caller id, formatted like an `ErrorSwallowed` site.
 * @param work — the background work; it must not fail (`E = never`) and needs
 *   no context (`R = never`), so resolve services before forking.
 */
export const forkBackground = (
  site: string,
  work: Effect.Effect<unknown, never>,
): Effect.Effect<void> =>
  Effect.serviceOption(BackgroundWork).pipe(
    Effect.flatMap((registry) =>
      Option.isSome(registry)
        ? registry.value.fork(site, work)
        : Effect.forkDaemon(guardBackgroundWork(site, work)).pipe(Effect.asVoid),
    ),
  );

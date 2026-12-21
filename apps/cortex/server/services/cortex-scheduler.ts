/**
 * cortex-scheduler.ts — Shared Effect-managed interval scheduler and
 * `ScheduleRegistry` host helper for Cortex server services (Item 217).
 *
 * Replaces ad-hoc `setInterval` / `setTimeout` loops across
 * `chat-schedule-service.ts`, `gateway-process-manager.ts`, and
 * `voice/speech-supervisor.ts` with one cancellable Effect-fiber-backed
 * scheduler that guarantees zero dangling timers after `stop()` / `dispose()`.
 */
import { Cause, Duration, Effect, Exit, Fiber, Schedule, Scope } from "effect";
import {
  makeScheduleRegistry,
  type ScheduleRegistryOptions,
  type ScheduleRegistryService,
} from "@reactive-agents/gateway";

/** Options controlling {@link ManagedIntervalScheduler} timing and behavior. */
export interface ManagedIntervalSchedulerOptions {
  /** Interval between ticks in milliseconds. Must be a positive finite number. */
  readonly intervalMs: number;
  /** Optional delay before the first tick fires (e.g. align to next minute boundary). */
  readonly initialDelayMs?: number;
  /** Optional label for diagnostic visibility. */
  readonly name?: string;
  /** Callback executed on every tick. Synchronous errors and rejections are contained. */
  readonly onTick: () => void | Promise<void>;
  /** Optional callback invoked if `onTick` throws or rejects. */
  readonly onError?: (error: unknown) => void;
  /** Optional skip-if-busy flag preventing overlapping async ticks (defaults to `true`). */
  readonly preventOverlap?: boolean;
}

/**
 * Cancellable interval scheduler backed by an Effect `Fiber` and
 * `Schedule.spaced`. Calling {@link stop} interrupts the fiber and cancels
 * any pending initial delay or spacing timer immediately.
 */
export class ManagedIntervalScheduler {
  private readonly intervalMs: number;
  private readonly initialDelayMs: number;
  private readonly onTick: () => void | Promise<void>;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly preventOverlap: boolean;
  private fiber: Fiber.RuntimeFiber<void, never> | null = null;
  private running = false;
  private stopped = true;

  constructor(options: ManagedIntervalSchedulerOptions) {
    this.intervalMs = Math.max(1, Math.floor(options.intervalMs));
    this.initialDelayMs = Math.max(0, Math.floor(options.initialDelayMs ?? options.intervalMs));
    this.onTick = options.onTick;
    this.onError = options.onError;
    this.preventOverlap = options.preventOverlap ?? true;
  }

  /** Whether the scheduler currently has an active fiber. */
  get isRunning(): boolean {
    return this.fiber !== null && !this.stopped;
  }

  /**
   * Start the scheduled loop. Idempotent: calling `start()` while already
   * running is a no-op.
   */
  start(): void {
    if (this.fiber !== null) return;
    this.stopped = false;

    const runOneTick = Effect.suspend(() => {
      if (this.stopped) return Effect.void;
      if (this.preventOverlap && this.running) return Effect.void;
      this.running = true;
      return Effect.tryPromise({
        try: async () => {
          await this.onTick();
        },
        catch: (err) => err,
      }).pipe(
        Effect.catchAll((err) =>
          Effect.sync(() => {
            this.onError?.(err);
          }),
        ),
        Effect.catchAllCause((cause) =>
          Cause.isInterruptedOnly(cause)
            ? Effect.failCause(cause)
            : Effect.sync(() => {
                this.onError?.(Cause.squash(cause));
              }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            this.running = false;
          }),
        ),
      );
    });

    const loop = Effect.gen(this, function* () {
      if (this.initialDelayMs > 0) {
        yield* Effect.sleep(Duration.millis(this.initialDelayMs));
      }
      if (this.stopped) return;
      yield* runOneTick.pipe(
        Effect.repeat(Schedule.spaced(Duration.millis(this.intervalMs))),
        Effect.asVoid,
      );
    }).pipe(
      Effect.catchAllCause((cause) =>
        Cause.isInterruptedOnly(cause) ? Effect.void : Effect.sync(() => {
          this.onError?.(Cause.squash(cause));
        }),
      ),
    );

    this.fiber = Effect.runFork(loop);
  }

  /**
   * Stop the scheduled loop synchronously. Safe to call repeatedly.
   * Marks the scheduler stopped and interrupts the underlying Effect fiber so
   * pending timers are cancelled and no future ticks fire.
   */
  stop(): void {
    this.stopped = true;
    const active = this.fiber;
    this.fiber = null;
    if (active !== null) {
      active.unsafeInterruptAsFork(active.id());
    }
  }

  /** Async teardown that awaits full fiber interruption before resolving. */
  async dispose(): Promise<void> {
    this.stopped = true;
    const active = this.fiber;
    this.fiber = null;
    if (active !== null) {
      await Effect.runPromise(Fiber.interrupt(active));
    }
  }
}

/** Handle wrapping a scoped `@reactive-agents/gateway` {@link ScheduleRegistryService}. */
export interface ScopedScheduleRegistry {
  readonly registry: ScheduleRegistryService;
  readonly close: () => Promise<void>;
}

/**
 * Create a scoped {@link ScheduleRegistryService} instance suitable for
 * imperative Cortex server hosts (`GatewayProcessManager`). Always call
 * {@link ScopedScheduleRegistry.close} on shutdown.
 */
export function createScopedScheduleRegistry(
  options: ScheduleRegistryOptions = {},
): ScopedScheduleRegistry {
  const scope = Effect.runSync(Scope.make());
  const registry = Effect.runSync(
    makeScheduleRegistry(options).pipe(Scope.extend(scope)),
  );
  let closed = false;
  return {
    registry,
    close: async () => {
      if (closed) return;
      closed = true;
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
}

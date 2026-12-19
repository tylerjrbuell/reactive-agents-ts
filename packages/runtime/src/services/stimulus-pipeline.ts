/**
 * stimulus-pipeline.ts — Zero-token Effect-native StimulusPipeline (Train 4 Slice 3).
 *
 * Evaluates incoming {@link StimulusEnvelope}s through composable deterministic
 * combinators (`dedupe`, `debounce`, `edgeTrigger` + cooldown, `precheck`,
 * `quietHours`, `cancelOn`) using Effect `Clock` and `Effect.sleep` (100%
 * `TestClock`-deterministic), persisting all 7 {@link StimulusOutcome} values
 * as immutable `StimulusEvaluated` facts on the C1 {@link RunStore}.
 */
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
} from "effect";
import type { StimulusEnvelope } from "../stimulus-envelope.js";
import type {
  RunLedgerValidationError,
  StimulusEvaluated,
  StimulusOutcome,
} from "./run-ledger-facts.js";
import { RunStoreService, type RunStore } from "./run-store.js";

// ─── Combinator Config Types ───

/** Deduplication combinator config (Trigger.dev TTL semantics). */
export interface StimulusDedupeConfig {
  /** Window in milliseconds during which duplicate keys are suppressed. */
  readonly ttlMs: number;
  /** Optional key extractor (defaults to `${ruleId}:${entityKey}:${stateHash}`). */
  readonly key?: (stimulus: StimulusEnvelope) => string;
}

/** Debounce combinator config (Inngest per-key burst-coalescing semantics). */
export interface StimulusDebounceConfig {
  /** Quiet window in milliseconds before the latest stimulus in a burst fires. */
  readonly windowMs: number;
  /** Optional coalescing key extractor (defaults to `${ruleId}:${entityKey}`). */
  readonly key?: (stimulus: StimulusEnvelope) => string;
}

/** Edge-trigger and cooldown combinator config. */
export interface StimulusEdgeTriggerConfig {
  /** Optional minimum milliseconds between consecutive firings for the same `(ruleId, entityKey)`. */
  readonly cooldownMs?: number;
  /** Optional state hash extractor (defaults to `stimulus.stateHash`). */
  readonly stateHash?: (stimulus: StimulusEnvelope) => string;
}

/** Return value accepted from a deterministic {@link StimulusPrecheckFn}. */
export type StimulusPrecheckResult =
  | boolean
  | { readonly pass: boolean; readonly reason?: string };

/** Deterministic zero-token predicate evaluated before firing a stimulus. */
export type StimulusPrecheckFn = (
  stimulus: StimulusEnvelope,
) => StimulusPrecheckResult | Effect.Effect<StimulusPrecheckResult, never>;

/**
 * Quiet-hours window config compatible with {@link CompiledBotHomeQuietHours}.
 *
 * Supports same-day (e.g. `09:00`–`17:00`) and overnight (e.g. `22:00`–`07:00`)
 * windows in any IANA timezone (defaults to `"UTC"`).
 */
export interface StimulusQuietHoursConfig {
  readonly enabled?: boolean;
  readonly start: string;
  readonly end: string;
  readonly timezone?: string;
  readonly policy?: "defer" | "drop" | "digest";
}

/** Cancellation combinator config for interrupting obsolete in-flight handlers. */
export interface StimulusCancelOnConfig {
  /** Optional concurrency key extractor (defaults to `${ruleId}:${entityKey}`). */
  readonly key?: (stimulus: StimulusEnvelope) => string;
  /** Optional predicate deciding whether `incoming` supersedes `active` (defaults to `true`). */
  readonly match?: (incoming: StimulusEnvelope, active: StimulusEnvelope) => boolean;
}

/** Composable zero-token evaluation rule for {@link StimulusPipeline.evaluate}. */
export interface StimulusRuleConfig {
  readonly dedupe?: StimulusDedupeConfig;
  readonly debounce?: StimulusDebounceConfig;
  readonly edgeTrigger?: StimulusEdgeTriggerConfig;
  readonly precheck?: StimulusPrecheckFn;
  readonly quietHours?: StimulusQuietHoursConfig;
  readonly cancelOn?: StimulusCancelOnConfig;
}

/** Deferred stimulus held in-memory when quiet hours fire with policy `"defer"` or `"digest"`. */
export interface DeferredStimulusEntry {
  readonly stimulus: StimulusEnvelope;
  readonly deferredAt: number;
  readonly policy: "defer" | "digest";
  readonly evaluation: StimulusEvaluated;
}

/** Result returned by {@link StimulusPipeline.evaluate}. */
export interface StimulusEvaluationResult<A = void> {
  readonly outcome: StimulusOutcome;
  readonly fired: boolean;
  readonly deferred?: boolean;
  readonly evaluation: StimulusEvaluated;
  readonly handlerResult?: A;
}

/** Zero-token StimulusPipeline service interface. */
export interface StimulusPipeline {
  /**
   * Evaluate a {@link StimulusEnvelope} against a {@link StimulusRuleConfig},
   * persisting the resulting {@link StimulusEvaluated} fact to the C1 {@link RunStore}
   * and executing `handler` only when the stimulus fires.
   */
  readonly evaluate: <A = void, E = never>(
    stimulus: StimulusEnvelope,
    rule?: StimulusRuleConfig,
    handler?: (stimulus: StimulusEnvelope) => Effect.Effect<A, E>,
  ) => Effect.Effect<StimulusEvaluationResult<A>, E | RunLedgerValidationError>;
  /** Inspect deferred stimuli queued during quiet hours (optionally filtered by `ruleId`). */
  readonly listDeferred: (
    ruleId?: string,
  ) => Effect.Effect<readonly DeferredStimulusEntry[], never>;
  /** Drain and return deferred stimuli queued during quiet hours (optionally filtered by `ruleId`). */
  readonly drainDeferred: (
    ruleId?: string,
  ) => Effect.Effect<readonly DeferredStimulusEntry[], never>;
}

/** Effect Context.Tag for {@link StimulusPipeline}. */
export class StimulusPipelineService extends Context.Tag("StimulusPipelineService")<
  StimulusPipelineService,
  StimulusPipeline
>() {}

// ─── Quiet Hours Pure Helper ───

function parseClockMinutes(hhmm: string): number {
  const [rawH, rawM] = hhmm.split(":");
  const hours = Number.parseInt(rawH ?? "0", 10);
  const minutes = Number.parseInt(rawM ?? "0", 10);
  return hours * 60 + minutes;
}

function clockMinutesInTimezone(timestampMs: number, timezone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(timestampMs));
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === "hour") {
      hour = Number.parseInt(part.value, 10);
    } else if (part.type === "minute") {
      minute = Number.parseInt(part.value, 10);
    }
  }
  const normalizedHour = hour === 24 ? 0 : hour;
  return normalizedHour * 60 + minute;
}

/**
 * Pure helper determining whether `timestampMs` falls within the configured
 * quiet-hours window (handling both same-day and overnight wrap-around windows
 * across IANA timezones).
 */
export function isWithinQuietHours(
  timestampMs: number,
  quietHours: StimulusQuietHoursConfig,
): boolean {
  if (quietHours.enabled === false) {
    return false;
  }
  const startMinutes = parseClockMinutes(quietHours.start);
  const endMinutes = parseClockMinutes(quietHours.end);
  if (startMinutes === endMinutes) {
    return false;
  }
  const timezone = quietHours.timezone ?? "UTC";
  const currentMinutes = clockMinutesInTimezone(timestampMs, timezone);
  if (startMinutes < endMinutes) {
    return currentMinutes >= startMinutes && currentMinutes < endMinutes;
  }
  return currentMinutes >= startMinutes || currentMinutes < endMinutes;
}

// ─── Internal State Types ───

interface EdgeTriggerRecord {
  readonly lastStateHash: string;
  readonly lastFiredAt: number;
}

interface PendingDebounceEntry {
  readonly deferred: Deferred.Deferred<"superseded">;
  readonly stimulus: StimulusEnvelope;
}

interface ActiveHandlerEntry {
  readonly stimulus: StimulusEnvelope;
  readonly stateHash: string;
  readonly fiber: Fiber.RuntimeFiber<unknown, unknown>;
  readonly cancelDeferred: Deferred.Deferred<StimulusEvaluationResult<never>>;
  cancelled: boolean;
}

// ─── Pipeline Factory & Live Layer ───

/**
 * Construct an in-process, zero-token {@link StimulusPipeline} backed by the
 * supplied C1 {@link RunStore}.
 */
export function makeStimulusPipeline(
  runStore: Pick<RunStore, "recordStimulusEvaluated">,
): StimulusPipeline {
  const dedupeExpiry = new Map<string, number>();
  const pendingDebounces = new Map<string, PendingDebounceEntry>();
  const edgeState = new Map<string, EdgeTriggerRecord>();
  const activeHandlers = new Map<string, ActiveHandlerEntry>();
  const deferredQueue: DeferredStimulusEntry[] = [];

  const persistOutcome = (
    stimulus: StimulusEnvelope,
    outcome: StimulusOutcome,
    reason: string,
    timestamp: number,
    stateHash: string,
    extraMetadata?: Readonly<Record<string, unknown>>,
  ): Effect.Effect<StimulusEvaluated, RunLedgerValidationError> =>
    runStore.recordStimulusEvaluated({
      ruleId: stimulus.vouched.ruleId,
      entityKey: stimulus.vouched.entityKey,
      stateHash,
      outcome,
      reason,
      timestamp,
      ...(stimulus.vouched.workItemId !== undefined
        ? { workItemId: stimulus.vouched.workItemId }
        : {}),
      ...(stimulus.vouched.runId !== undefined ? { runId: stimulus.vouched.runId } : {}),
      metadata: {
        wakeupId: stimulus.vouched.wakeupId,
        source: stimulus.vouched.source,
        trusted: stimulus.vouched.trusted,
        ...(extraMetadata ?? {}),
      },
    });

  return {
    evaluate: <A = void, E = never>(
      stimulus: StimulusEnvelope,
      rule: StimulusRuleConfig = {},
      handler?: (stimulus: StimulusEnvelope) => Effect.Effect<A, E>,
    ): Effect.Effect<StimulusEvaluationResult<A>, E | RunLedgerValidationError> =>
      Effect.gen(function* () {
        let now = yield* Clock.currentTimeMillis;
        const effectiveStateHash =
          rule.edgeTrigger?.stateHash?.(stimulus) ?? stimulus.stateHash;

        // 1. Dedupe (Trigger.dev TTL semantics)
        if (rule.dedupe !== undefined && rule.dedupe.ttlMs > 0) {
          const dedupeKey =
            rule.dedupe.key?.(stimulus) ??
            `${stimulus.vouched.ruleId}:${stimulus.vouched.entityKey}:${effectiveStateHash}`;
          const expiresAt = dedupeExpiry.get(dedupeKey);
          if (expiresAt !== undefined && now < expiresAt) {
            const evaluation = yield* persistOutcome(
              stimulus,
              "deduped",
              `Duplicate stimulus suppressed within ${rule.dedupe.ttlMs}ms TTL`,
              now,
              effectiveStateHash,
              { dedupeKey, ttlMs: rule.dedupe.ttlMs },
            );
            return { outcome: "deduped", fired: false, evaluation };
          }
          dedupeExpiry.set(dedupeKey, now + rule.dedupe.ttlMs);
        }

        // 2. Debounce (Inngest per-key burst-coalescing semantics)
        if (rule.debounce !== undefined && rule.debounce.windowMs > 0) {
          const debounceKey =
            rule.debounce.key?.(stimulus) ??
            `${stimulus.vouched.ruleId}:${stimulus.vouched.entityKey}`;
          const existing = pendingDebounces.get(debounceKey);
          if (existing !== undefined) {
            yield* Deferred.succeed(existing.deferred, "superseded");
          }

          const myDeferred = yield* Deferred.make<"superseded">();
          const entry: PendingDebounceEntry = { deferred: myDeferred, stimulus };
          pendingDebounces.set(debounceKey, entry);

          const raceWinner = yield* Effect.race(
            Deferred.await(myDeferred),
            Effect.sleep(Duration.millis(rule.debounce.windowMs)).pipe(
              Effect.as("ready" as const),
            ),
          );

          if (raceWinner === "superseded") {
            const supersededAt = yield* Clock.currentTimeMillis;
            const evaluation = yield* persistOutcome(
              stimulus,
              "debounced",
              `Superseded by newer stimulus within ${rule.debounce.windowMs}ms debounce window`,
              supersededAt,
              effectiveStateHash,
              { debounceKey, windowMs: rule.debounce.windowMs },
            );
            return { outcome: "debounced", fired: false, evaluation };
          }

          if (pendingDebounces.get(debounceKey) === entry) {
            pendingDebounces.delete(debounceKey);
          }
          now = yield* Clock.currentTimeMillis;
        }

        // 3. Edge trigger + cooldown
        const edgeKey = `${stimulus.vouched.ruleId}:${stimulus.vouched.entityKey}`;
        if (rule.edgeTrigger !== undefined) {
          const prev = edgeState.get(edgeKey);
          if (prev !== undefined) {
            if (prev.lastStateHash === effectiveStateHash) {
              const evaluation = yield* persistOutcome(
                stimulus,
                "edge_suppressed",
                "State hash unchanged since last firing",
                now,
                effectiveStateHash,
                { suppressionReason: "unchanged-state-hash" },
              );
              return { outcome: "edge_suppressed", fired: false, evaluation };
            }
            const cooldownMs = rule.edgeTrigger.cooldownMs ?? 0;
            if (cooldownMs > 0 && now - prev.lastFiredAt < cooldownMs) {
              const evaluation = yield* persistOutcome(
                stimulus,
                "edge_suppressed",
                `Suppressed during ${cooldownMs}ms edge trigger cooldown`,
                now,
                effectiveStateHash,
                {
                  suppressionReason: "cooldown",
                  cooldownMs,
                  remainingMs: cooldownMs - (now - prev.lastFiredAt),
                },
              );
              return { outcome: "edge_suppressed", fired: false, evaluation };
            }
          }
        }

        // 4. Deterministic precheck
        if (rule.precheck !== undefined) {
          const rawCheck = rule.precheck(stimulus);
          const resolvedCheck = Effect.isEffect(rawCheck)
            ? yield* rawCheck
            : rawCheck;
          const passed =
            typeof resolvedCheck === "boolean" ? resolvedCheck : resolvedCheck.pass;
          const checkReason =
            typeof resolvedCheck === "boolean"
              ? "Deterministic precheck returned false"
              : (resolvedCheck.reason ?? "Deterministic precheck returned false");
          if (!passed) {
            const evaluation = yield* persistOutcome(
              stimulus,
              "precheck_skipped",
              checkReason,
              now,
              effectiveStateHash,
            );
            return { outcome: "precheck_skipped", fired: false, evaluation };
          }
        }

        // 5. Quiet hours
        if (rule.quietHours !== undefined && isWithinQuietHours(now, rule.quietHours)) {
          const policy = rule.quietHours.policy ?? "defer";
          const evaluation = yield* persistOutcome(
            stimulus,
            "quiet_hours_deferred",
            policy === "drop"
              ? "Stimulus dropped during quiet hours"
              : `Stimulus deferred during quiet hours (policy=${policy})`,
            now,
            effectiveStateHash,
            {
              quietHoursPolicy: policy,
              timezone: rule.quietHours.timezone ?? "UTC",
              start: rule.quietHours.start,
              end: rule.quietHours.end,
            },
          );
          if (policy !== "drop") {
            deferredQueue.push({
              stimulus,
              deferredAt: now,
              policy,
              evaluation,
            });
          }
          return {
            outcome: "quiet_hours_deferred",
            fired: false,
            deferred: policy !== "drop",
            evaluation,
          };
        }

        // Commit edge state once all non-firing gates have passed
        if (rule.edgeTrigger !== undefined) {
          edgeState.set(edgeKey, {
            lastStateHash: effectiveStateHash,
            lastFiredAt: now,
          });
        }

        // 6. CancelOn (interrupt obsolete in-flight handler fiber)
        const cancelKey =
          rule.cancelOn !== undefined
            ? (rule.cancelOn.key?.(stimulus) ??
              `${stimulus.vouched.ruleId}:${stimulus.vouched.entityKey}`)
            : undefined;

        if (rule.cancelOn !== undefined && cancelKey !== undefined) {
          const active = activeHandlers.get(cancelKey);
          if (active !== undefined) {
            const shouldCancel =
              rule.cancelOn.match !== undefined
                ? rule.cancelOn.match(stimulus, active.stimulus)
                : true;
            if (shouldCancel) {
              active.cancelled = true;
              activeHandlers.delete(cancelKey);
              yield* Fiber.interrupt(active.fiber);
              const cancelledAt = yield* Clock.currentTimeMillis;
              const cancelledEval = yield* persistOutcome(
                active.stimulus,
                "cancelled",
                `Superseded in-flight by stimulus wakeupId=${stimulus.vouched.wakeupId}`,
                cancelledAt,
                active.stateHash,
                { supersededByWakeupId: stimulus.vouched.wakeupId, cancelKey },
              );
              yield* Deferred.succeed(active.cancelDeferred, {
                outcome: "cancelled",
                fired: false,
                evaluation: cancelledEval,
              });
            }
          }
        }

        // 7. Fire handler (or record immediate fire if no handler was provided)
        if (handler === undefined) {
          const evaluation = yield* persistOutcome(
            stimulus,
            "fired",
            "Stimulus passed all zero-token pipeline gates and fired",
            now,
            effectiveStateHash,
          );
          return { outcome: "fired", fired: true, evaluation };
        }

        if (rule.cancelOn !== undefined && cancelKey !== undefined) {
          const handlerFiber = yield* Effect.fork(handler(stimulus));
          const cancelDeferred = yield* Deferred.make<StimulusEvaluationResult<never>>();
          const entry: ActiveHandlerEntry = {
            stimulus,
            stateHash: effectiveStateHash,
            fiber: handlerFiber,
            cancelDeferred,
            cancelled: false,
          };
          activeHandlers.set(cancelKey, entry);

          const exit = yield* Fiber.await(handlerFiber);
          if (activeHandlers.get(cancelKey) === entry) {
            activeHandlers.delete(cancelKey);
          }

          const polledCancel = yield* Deferred.poll(cancelDeferred);
          if (Option.isSome(polledCancel)) {
            return yield* polledCancel.value;
          }
          if (entry.cancelled) {
            return yield* Deferred.await(cancelDeferred);
          }
          if (Exit.isSuccess(exit)) {
            const firedAt = yield* Clock.currentTimeMillis;
            const evaluation = yield* persistOutcome(
              stimulus,
              "fired",
              "Stimulus passed all zero-token pipeline gates and fired",
              firedAt,
              effectiveStateHash,
            );
            return {
              outcome: "fired",
              fired: true,
              evaluation,
              handlerResult: exit.value,
            };
          }
          return yield* Effect.failCause(exit.cause);
        }

        const handlerResult = yield* handler(stimulus);
        const firedAt = yield* Clock.currentTimeMillis;
        const evaluation = yield* persistOutcome(
          stimulus,
          "fired",
          "Stimulus passed all zero-token pipeline gates and fired",
          firedAt,
          effectiveStateHash,
        );
        return {
          outcome: "fired",
          fired: true,
          evaluation,
          handlerResult,
        };
      }),

    listDeferred: (ruleId) =>
      Effect.sync(() =>
        ruleId === undefined
          ? [...deferredQueue]
          : deferredQueue.filter((e) => e.stimulus.vouched.ruleId === ruleId),
      ),

    drainDeferred: (ruleId) =>
      Effect.sync(() => {
        if (ruleId === undefined) {
          const drained = [...deferredQueue];
          deferredQueue.length = 0;
          return drained;
        }
        const drained: DeferredStimulusEntry[] = [];
        const remaining: DeferredStimulusEntry[] = [];
        for (const entry of deferredQueue) {
          if (entry.stimulus.vouched.ruleId === ruleId) {
            drained.push(entry);
          } else {
            remaining.push(entry);
          }
        }
        deferredQueue.length = 0;
        deferredQueue.push(...remaining);
        return drained;
      }),
  };
}

/** Live Effect Layer providing {@link StimulusPipelineService} backed by {@link RunStoreService}. */
export const StimulusPipelineLive: Layer.Layer<
  StimulusPipelineService,
  never,
  RunStoreService
> = Layer.effect(
  StimulusPipelineService,
  Effect.gen(function* () {
    const runStore = yield* RunStoreService;
    return makeStimulusPipeline(runStore);
  }),
);

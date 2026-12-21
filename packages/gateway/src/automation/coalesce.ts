import { Effect, Ref, Schema } from "effect";

// ─── Schemas & Types ─────────────────────────────────────────────────────────

/**
 * Concurrency policy enforced when a stimulus arrives while an automation run
 * is already in flight.
 */
export const ConcurrencyPolicySchema = Schema.Literal(
  "skip-if-running",
  "queue-latest",
  "cancel-previous",
);

/** See {@link ConcurrencyPolicySchema}. */
export type ConcurrencyPolicy = typeof ConcurrencyPolicySchema.Type;

/**
 * Debounce/coalesce policy for collapsing rapid bursts under the same
 * `dedupeKey` into a single batched stimulus.
 */
export const CoalescePolicySchema = Schema.Struct({
  /** Minimum window (ms) to accumulate events before flushing a batch. */
  windowMs: Schema.Number,
  /** Default deduplication bucket key when caller does not supply an override. */
  dedupeKey: Schema.optional(Schema.String),
  /** Maximum items retained per batch (oldest items dropped on overflow). */
  maxBatchSize: Schema.optional(Schema.Number),
});

/** See {@link CoalescePolicySchema}. */
export type CoalescePolicy = typeof CoalescePolicySchema.Type;

/** A flushed batch produced by {@link CoalesceBuffer}. */
export interface CoalescedBatch<T = unknown> {
  readonly dedupeKey: string;
  readonly items: readonly T[];
  readonly firstTimestampMs: number;
  readonly lastTimestampMs: number;
  readonly droppedCount: number;
}

/** Result of enqueueing a single item into a {@link CoalesceBuffer}. */
export interface EnqueueResult {
  readonly key: string;
  readonly batchSize: number;
  readonly droppedCount: number;
}

/** Ref-backed buffer that collapses rapid event bursts by dedupe key. */
export interface CoalesceBuffer<T = unknown> {
  readonly enqueue: (
    item: T,
    keyOverride?: string,
  ) => Effect.Effect<EnqueueResult, never>;
  readonly flushReady: (
    nowMsOverride?: number,
  ) => Effect.Effect<readonly CoalescedBatch<T>[], never>;
  readonly flushAll: () => Effect.Effect<readonly CoalescedBatch<T>[], never>;
  readonly pendingCount: () => Effect.Effect<number, never>;
}

/** Decision returned by {@link AutomationGate.tryAcquire}. */
export type GateDecision<T = unknown> =
  | {
      readonly action: "run";
      readonly runId: number;
      readonly cancelledRunId?: number;
    }
  | {
      readonly action: "skip";
      readonly reason: "already-running";
    }
  | {
      readonly action: "queued";
      readonly payload: T;
      readonly replacedPrevious: boolean;
    };

/** Snapshot of an {@link AutomationGate}'s live execution state. */
export interface GateStatus {
  readonly running: boolean;
  readonly activeRunId: number | null;
  readonly hasQueued: boolean;
  readonly cancelledCount: number;
}

/** Ref-backed concurrency gate enforcing {@link ConcurrencyPolicy}. */
export interface AutomationGate<T = unknown> {
  readonly tryAcquire: (payload: T) => Effect.Effect<GateDecision<T>, never>;
  readonly complete: (
    runId: number,
  ) => Effect.Effect<
    { readonly next: { readonly runId: number; readonly payload: T } | null },
    never
  >;
  readonly isCancelled: (runId: number) => Effect.Effect<boolean, never>;
  readonly status: () => Effect.Effect<GateStatus, never>;
}

// ─── Coalesce Buffer ─────────────────────────────────────────────────────────

interface BucketState<T> {
  readonly items: readonly T[];
  readonly firstTimestampMs: number;
  readonly lastTimestampMs: number;
  readonly droppedCount: number;
}

/**
 * Create a deterministic, Effect `Ref`-backed {@link CoalesceBuffer}.
 * Collapses rapid bursts sharing a `dedupeKey` into one batched stimulus.
 * When `maxBatchSize` is exceeded, oldest entries are dropped and counted.
 */
export const makeCoalesceBuffer = <T = unknown>(
  policy: CoalescePolicy,
  options?: { readonly nowMs?: () => number },
): Effect.Effect<CoalesceBuffer<T>, never> => {
  const nowMs = options?.nowMs ?? (() => Date.now());
  const defaultKey = policy.dedupeKey ?? "default";
  const maxBatchSize =
    policy.maxBatchSize !== undefined && policy.maxBatchSize > 0
      ? Math.floor(policy.maxBatchSize)
      : undefined;

  return Effect.gen(function* () {
    const ref = yield* Ref.make<ReadonlyMap<string, BucketState<T>>>(new Map());

    const enqueue = (
      item: T,
      keyOverride?: string,
    ): Effect.Effect<EnqueueResult, never> =>
      Effect.suspend(() => {
        const key = keyOverride ?? defaultKey;
        const ts = nowMs();
        return Ref.modify(ref, (buckets) => {
          const prev = buckets.get(key);
          const combined = prev ? [...prev.items, item] : [item];
          let nextItems = combined;
          let dropped = prev?.droppedCount ?? 0;

          if (maxBatchSize !== undefined && nextItems.length > maxBatchSize) {
            const overflow = nextItems.length - maxBatchSize;
            nextItems = nextItems.slice(overflow);
            dropped += overflow;
          }

          const nextBucket: BucketState<T> = {
            items: nextItems,
            firstTimestampMs: prev?.firstTimestampMs ?? ts,
            lastTimestampMs: ts,
            droppedCount: dropped,
          };

          const updated = new Map(buckets);
          updated.set(key, nextBucket);
          return [
            {
              key,
              batchSize: nextBucket.items.length,
              droppedCount: nextBucket.droppedCount,
            },
            updated,
          ];
        });
      });

    const flushReady = (
      nowMsOverride?: number,
    ): Effect.Effect<readonly CoalescedBatch<T>[], never> =>
      Effect.suspend(() => {
        const current = nowMsOverride ?? nowMs();
        return Ref.modify(ref, (buckets) => {
          const ready: CoalescedBatch<T>[] = [];
          const remaining = new Map<string, BucketState<T>>();

          for (const [key, bucket] of buckets.entries()) {
            if (current - bucket.firstTimestampMs >= policy.windowMs) {
              ready.push({
                dedupeKey: key,
                items: bucket.items,
                firstTimestampMs: bucket.firstTimestampMs,
                lastTimestampMs: bucket.lastTimestampMs,
                droppedCount: bucket.droppedCount,
              });
            } else {
              remaining.set(key, bucket);
            }
          }

          return [ready, remaining];
        });
      });

    const flushAll = (): Effect.Effect<readonly CoalescedBatch<T>[], never> =>
      Ref.modify(ref, (buckets) => {
        const all: CoalescedBatch<T>[] = [];
        for (const [key, bucket] of buckets.entries()) {
          all.push({
            dedupeKey: key,
            items: bucket.items,
            firstTimestampMs: bucket.firstTimestampMs,
            lastTimestampMs: bucket.lastTimestampMs,
            droppedCount: bucket.droppedCount,
          });
        }
        return [all, new Map<string, BucketState<T>>()];
      });

    const pendingCount = (): Effect.Effect<number, never> =>
      Ref.get(ref).pipe(
        Effect.map((buckets) => {
          let total = 0;
          for (const bucket of buckets.values()) {
            total += bucket.items.length;
          }
          return total;
        }),
      );

    return { enqueue, flushReady, flushAll, pendingCount };
  });
};

// ─── Concurrency Gate ────────────────────────────────────────────────────────

interface GateState<T> {
  readonly nextRunId: number;
  readonly activeRunId: number | null;
  readonly queued: { readonly hasValue: true; readonly payload: T } | { readonly hasValue: false };
  readonly cancelledRunIds: ReadonlySet<number>;
}

/**
 * Create a deterministic, Effect `Ref`-backed {@link AutomationGate} enforcing
 * `skip-if-running`, `queue-latest`, or `cancel-previous`.
 */
export const makeAutomationGate = <T = unknown>(
  policy: ConcurrencyPolicy,
): Effect.Effect<AutomationGate<T>, never> =>
  Effect.gen(function* () {
    const ref = yield* Ref.make<GateState<T>>({
      nextRunId: 1,
      activeRunId: null,
      queued: { hasValue: false },
      cancelledRunIds: new Set<number>(),
    });

    const tryAcquire = (payload: T): Effect.Effect<GateDecision<T>, never> =>
      Ref.modify(ref, (state): [GateDecision<T>, GateState<T>] => {
        if (state.activeRunId === null) {
          const runId = state.nextRunId;
          return [
            { action: "run", runId },
            {
              ...state,
              nextRunId: runId + 1,
              activeRunId: runId,
            },
          ];
        }

        if (policy === "skip-if-running") {
          return [{ action: "skip", reason: "already-running" }, state];
        }

        if (policy === "queue-latest") {
          const replacedPrevious = state.queued.hasValue;
          return [
            { action: "queued", payload, replacedPrevious },
            {
              ...state,
              queued: { hasValue: true, payload },
            },
          ];
        }

        // policy === "cancel-previous"
        const cancelledRunId = state.activeRunId;
        const runId = state.nextRunId;
        const nextCancelled = new Set(state.cancelledRunIds);
        nextCancelled.add(cancelledRunId);
        return [
          { action: "run", runId, cancelledRunId },
          {
            ...state,
            nextRunId: runId + 1,
            activeRunId: runId,
            cancelledRunIds: nextCancelled,
          },
        ];
      });

    const complete = (
      runId: number,
    ): Effect.Effect<
      { readonly next: { readonly runId: number; readonly payload: T } | null },
      never
    > =>
      Ref.modify(
        ref,
        (
          state,
        ): [
          { readonly next: { readonly runId: number; readonly payload: T } | null },
          GateState<T>,
        ] => {
          if (state.activeRunId !== runId) {
            return [{ next: null }, state];
          }

        if (state.queued.hasValue) {
          const promotedId = state.nextRunId;
          const promotedPayload = state.queued.payload;
          return [
            { next: { runId: promotedId, payload: promotedPayload } },
            {
              ...state,
              nextRunId: promotedId + 1,
              activeRunId: promotedId,
              queued: { hasValue: false },
            },
          ];
        }

        return [
          { next: null },
          {
            ...state,
            activeRunId: null,
          },
        ];
      });

    const isCancelled = (runId: number): Effect.Effect<boolean, never> =>
      Ref.get(ref).pipe(Effect.map((state) => state.cancelledRunIds.has(runId)));

    const status = (): Effect.Effect<GateStatus, never> =>
      Ref.get(ref).pipe(
        Effect.map((state) => ({
          running: state.activeRunId !== null,
          activeRunId: state.activeRunId,
          hasQueued: state.queued.hasValue,
          cancelledCount: state.cancelledRunIds.size,
        })),
      );

    return { tryAcquire, complete, isCancelled, status };
  });

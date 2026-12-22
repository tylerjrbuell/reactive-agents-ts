/**
 * wait-service.ts — Unified durable WaitService (`event OR deadline`) with
 * ledger deduplication and at-most-once wakeup delivery (Train 4 Slice 3).
 *
 * Implements Restate Awakeable semantics over the C1 {@link RunStore} SQLite
 * database: durable waits are persisted with a unique `dedupKey`, re-awaiting
 * a pre-settled wait returns immediately from SQLite, duplicate event
 * deliveries are atomic no-ops, and pending waits race `Deferred.await`
 * against `Effect.sleep` via `Effect.race` (100% `TestClock`-deterministic).
 */
import {
  Clock,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  Layer,
  ParseResult,
  Schema,
} from "effect";
import { randomUUID } from "node:crypto";
import type { DatabaseLike } from "@reactive-agents/runtime-shim";
import { emitBotFact } from "./bot-fact-emitter.js";
import { RunStoreService } from "./run-store.js";

// ─── Schemas ───

/** All valid lifecycle statuses for a {@link DurableWait}. */
export const DURABLE_WAIT_STATUSES = [
  "pending",
  "resolved_event",
  "resolved_deadline",
  "cancelled",
] as const;

/** Effect Schema for {@link DurableWaitStatus}. */
export const DurableWaitStatusSchema = Schema.Literal(...DURABLE_WAIT_STATUSES);
/** Persisted lifecycle status of a {@link DurableWait}. */
export type DurableWaitStatus = typeof DurableWaitStatusSchema.Type;

/** Effect Schema for a durable wait persisted in `runs.db` (`durable_waits`). */
export const DurableWaitSchema = Schema.Struct({
  waitId: Schema.NonEmptyTrimmedString,
  dedupKey: Schema.NonEmptyTrimmedString,
  eventName: Schema.NonEmptyTrimmedString,
  entityKey: Schema.optional(Schema.NonEmptyTrimmedString),
  workItemId: Schema.optional(Schema.NonEmptyTrimmedString),
  runId: Schema.optional(Schema.NonEmptyTrimmedString),
  deadlineAt: Schema.Finite,
  status: DurableWaitStatusSchema,
  payload: Schema.optional(Schema.Unknown),
  wakeupId: Schema.optional(Schema.NonEmptyTrimmedString),
  createdAt: Schema.Finite,
  resolvedAt: Schema.optional(Schema.Finite),
});
/** Durable wait row persisted on the C1 {@link RunStore}. */
export type DurableWait = typeof DurableWaitSchema.Type;

// ─── Typed Errors ───

/** Typed error raised when a wait input fails schema or parameter validation. */
export class WaitValidationError extends Data.TaggedError("WaitValidationError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Typed error raised when a referenced durable wait cannot be found. */
export class WaitNotFoundError extends Data.TaggedError("WaitNotFoundError")<{
  readonly waitId?: string;
  readonly dedupKey?: string;
  readonly message: string;
}> {}

// ─── Store & Service Types ───

/** Input accepted by {@link DurableWaitStore.createOrGetDurableWait}. */
export interface CreateDurableWaitInput {
  readonly waitId: string;
  readonly dedupKey: string;
  readonly eventName: string;
  readonly entityKey?: string;
  readonly workItemId?: string;
  readonly runId?: string;
  readonly deadlineAt: number;
  readonly createdAt: number;
}

/** Result returned by {@link DurableWaitStore.createOrGetDurableWait}. */
export interface CreateOrGetDurableWaitResult {
  readonly wait: DurableWait;
  readonly created: boolean;
}

/** Optional filters accepted by {@link DurableWaitStore.listDurableWaits}. */
export interface ListWaitsFilter {
  readonly status?: DurableWaitStatus;
  readonly eventName?: string;
  readonly entityKey?: string;
  readonly workItemId?: string;
  readonly runId?: string;
}

/** Input accepted by {@link DurableWaitStore.resolveDurableWaitEvent}. */
export interface ResolveDurableWaitEventInput {
  readonly waitId?: string;
  readonly dedupKey?: string;
  readonly payload?: unknown;
  readonly wakeupId?: string;
  readonly resolvedAt: number;
}

/** Result returned by {@link WaitServiceApi.deliverEvent} and {@link DurableWaitStore.resolveDurableWaitEvent}. */
export interface DeliverEventResult {
  readonly delivered: boolean;
  readonly alreadyResolved: boolean;
  readonly wait: DurableWait;
}

/** Result returned by {@link WaitServiceApi.cancelWait} and {@link DurableWaitStore.cancelDurableWait}. */
export interface CancelWaitResult {
  readonly cancelled: boolean;
  readonly alreadyResolved: boolean;
  readonly wait: DurableWait;
}

/** Durable wait persistence operations mixed into {@link RunStore} over `runs.db`. */
export interface DurableWaitStore {
  /** Create a new pending durable wait, or return the existing row for `dedupKey`. */
  readonly createOrGetDurableWait: (
    input: CreateDurableWaitInput,
  ) => Effect.Effect<CreateOrGetDurableWaitResult, WaitValidationError>;
  /** Fetch a {@link DurableWait} by `waitId`, or `undefined` if unknown. */
  readonly getDurableWait: (waitId: string) => Effect.Effect<DurableWait | undefined, never>;
  /** Fetch a {@link DurableWait} by `dedupKey`, or `undefined` if unknown. */
  readonly getDurableWaitByDedupKey: (
    dedupKey: string,
  ) => Effect.Effect<DurableWait | undefined, never>;
  /** List {@link DurableWait} rows ordered by `created_at ASC, wait_id ASC`. */
  readonly listDurableWaits: (
    filter?: ListWaitsFilter,
  ) => Effect.Effect<readonly DurableWait[], never>;
  /** Atomically transition a pending wait to `resolved_event` (idempotent on duplicates). */
  readonly resolveDurableWaitEvent: (
    input: ResolveDurableWaitEventInput,
  ) => Effect.Effect<DeliverEventResult, WaitValidationError | WaitNotFoundError>;
  /** Atomically transition a pending wait to `resolved_deadline` (no-op if already settled). */
  readonly resolveDurableWaitDeadline: (
    waitId: string,
    resolvedAt: number,
  ) => Effect.Effect<DurableWait, WaitNotFoundError>;
  /** Atomically transition a pending wait to `cancelled` (idempotent if already settled). */
  readonly cancelDurableWait: (
    waitId: string,
    resolvedAt: number,
  ) => Effect.Effect<CancelWaitResult, WaitNotFoundError>;
}

/** High-level outcome of awaiting a {@link DurableWait}. */
export type WaitOutcome = "event" | "deadline" | "cancelled";

/** Input accepted by {@link WaitServiceApi.awaitWait} and {@link WaitServiceApi.registerWait}. */
export interface AwaitWaitInput {
  readonly waitId?: string;
  readonly dedupKey: string;
  readonly eventName: string;
  readonly entityKey?: string;
  readonly workItemId?: string;
  readonly runId?: string;
  /** Absolute epoch-ms deadline. Supply either `deadlineAt` or `timeoutMs`. */
  readonly deadlineAt?: number;
  /** Relative timeout in ms from Effect `Clock.currentTimeMillis`. Supply either `timeoutMs` or `deadlineAt`. */
  readonly timeoutMs?: number;
}

/** Input accepted by {@link WaitServiceApi.deliverEvent}. */
export interface DeliverEventInput {
  readonly waitId?: string;
  readonly dedupKey?: string;
  readonly payload?: unknown;
  readonly wakeupId?: string;
}

/** Result returned by {@link WaitServiceApi.awaitWait}. */
export interface WaitResult {
  readonly outcome: WaitOutcome;
  readonly wait: DurableWait;
  readonly payload?: unknown;
}

/** Unified durable event-or-deadline {@link WaitService} interface. */
export interface WaitServiceApi {
  /**
   * Persist (or idempotently reuse by `dedupKey`) a durable wait without blocking.
   * Useful for pre-registering a wait before delivering events or replaying `awaitWait`.
   */
  readonly registerWait: (
    input: AwaitWaitInput,
  ) => Effect.Effect<CreateOrGetDurableWaitResult, WaitValidationError>;
  /**
   * Persist (or reuse by `dedupKey`) a durable wait and block until either an
   * event is delivered, the deadline elapses, or the wait is cancelled.
   * Pre-settled waits return immediately from SQLite without sleeping.
   */
  readonly awaitWait: (
    input: AwaitWaitInput,
  ) => Effect.Effect<WaitResult, WaitValidationError | WaitNotFoundError>;
  /**
   * Atomically deliver an event to a pending wait (by `waitId` or `dedupKey`)
   * with at-most-once wakeup semantics. Duplicate deliveries are no-ops.
   */
  readonly deliverEvent: (
    input: DeliverEventInput,
  ) => Effect.Effect<DeliverEventResult, WaitValidationError | WaitNotFoundError>;
  /** Cancel a pending wait and wake any blocked waiters with outcome `"cancelled"`. */
  readonly cancelWait: (
    waitId: string,
  ) => Effect.Effect<CancelWaitResult, WaitNotFoundError>;
  /** Fetch a {@link DurableWait} by `waitId`, or `undefined` if unknown. */
  readonly getWait: (waitId: string) => Effect.Effect<DurableWait | undefined, never>;
  /** Fetch a {@link DurableWait} by `dedupKey`, or `undefined` if unknown. */
  readonly getWaitByDedupKey: (
    dedupKey: string,
  ) => Effect.Effect<DurableWait | undefined, never>;
  /** List {@link DurableWait} rows matching optional filters. */
  readonly listWaits: (
    filter?: ListWaitsFilter,
  ) => Effect.Effect<readonly DurableWait[], never>;
}

/** Effect Context.Tag for {@link WaitServiceApi}. */
export class WaitService extends Context.Tag("WaitService")<
  WaitService,
  WaitServiceApi
>() {}

// ─── Internal SQLite Row & Helpers ───

interface DurableWaitDbRow {
  wait_id: string;
  dedup_key: string;
  event_name: string;
  entity_key: string | null;
  work_item_id: string | null;
  run_id: string | null;
  deadline_at: number;
  status: string;
  payload_json: string | null;
  wakeup_id: string | null;
  created_at: number;
  resolved_at: number | null;
}

const WAIT_COLS =
  "wait_id, dedup_key, event_name, entity_key, work_item_id, run_id, deadline_at, status, payload_json, wakeup_id, created_at, resolved_at";

function waitFromRow(row: DurableWaitDbRow): DurableWait {
  const payload =
    row.payload_json !== null ? (JSON.parse(row.payload_json) as unknown) : undefined;
  return {
    waitId: row.wait_id,
    dedupKey: row.dedup_key,
    eventName: row.event_name,
    ...(row.entity_key !== null ? { entityKey: row.entity_key } : {}),
    ...(row.work_item_id !== null ? { workItemId: row.work_item_id } : {}),
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
    deadlineAt: row.deadline_at,
    status: row.status as DurableWaitStatus,
    ...(payload !== undefined ? { payload } : {}),
    ...(row.wakeup_id !== null ? { wakeupId: row.wakeup_id } : {}),
    createdAt: row.created_at,
    ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
  };
}

export function decodeWait(value: unknown): Effect.Effect<DurableWait, WaitValidationError> {
  return Schema.decodeUnknown(DurableWaitSchema, { errors: "all" })(value).pipe(
    Effect.mapError(
      (parseErr) =>
        new WaitValidationError({
          message: `Invalid durable wait: ${ParseResult.TreeFormatter.formatErrorSync(parseErr)}`,
          cause: parseErr,
        }),
    ),
  );
}

function toWaitResult(wait: DurableWait): WaitResult {
  const outcome: WaitOutcome =
    wait.status === "resolved_event"
      ? "event"
      : wait.status === "cancelled"
        ? "cancelled"
        : "deadline";
  return {
    outcome,
    wait,
    ...(wait.payload !== undefined ? { payload: wait.payload } : {}),
  };
}

// ─── SQLite DDL & Store Factory ───

/** Create the `durable_waits` table and indexes idempotently inside `runs.db`. */
export function initDurableWaitSchema(db: DatabaseLike): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS durable_waits (
      wait_id TEXT PRIMARY KEY,
      dedup_key TEXT NOT NULL UNIQUE,
      event_name TEXT NOT NULL,
      entity_key TEXT,
      work_item_id TEXT,
      run_id TEXT,
      deadline_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT,
      wakeup_id TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_durable_waits_status_deadline ON durable_waits (status, deadline_at);
    CREATE INDEX IF NOT EXISTS idx_durable_waits_event_entity ON durable_waits (event_name, entity_key, status);
    CREATE INDEX IF NOT EXISTS idx_durable_waits_work_item ON durable_waits (work_item_id);
  `);
}

/** Construct the {@link DurableWaitStore} operations bound to an open `runs.db` handle. */
export function makeDurableWaitStore(db: DatabaseLike): DurableWaitStore {
  const readByWaitId = (waitId: string): DurableWaitDbRow | undefined =>
    (db.query(`SELECT ${WAIT_COLS} FROM durable_waits WHERE wait_id = ?`).get(waitId) as
      | DurableWaitDbRow
      | null
      | undefined) ?? undefined;

  const readByDedupKey = (dedupKey: string): DurableWaitDbRow | undefined =>
    (db.query(`SELECT ${WAIT_COLS} FROM durable_waits WHERE dedup_key = ?`).get(dedupKey) as
      | DurableWaitDbRow
      | null
      | undefined) ?? undefined;

  return {
    createOrGetDurableWait: (input) =>
      Effect.gen(function* () {
        const validated = yield* decodeWait({
          waitId: input.waitId,
          dedupKey: input.dedupKey,
          eventName: input.eventName,
          ...(input.entityKey !== undefined ? { entityKey: input.entityKey } : {}),
          ...(input.workItemId !== undefined ? { workItemId: input.workItemId } : {}),
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          deadlineAt: input.deadlineAt,
          status: "pending",
          createdAt: input.createdAt,
        });

        const existing = readByDedupKey(validated.dedupKey);
        if (existing !== undefined) {
          return { wait: waitFromRow(existing), created: false };
        }

        const res = db
          .query(
            `INSERT OR IGNORE INTO durable_waits (${WAIT_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL)`,
          )
          .run(
            validated.waitId,
            validated.dedupKey,
            validated.eventName,
            validated.entityKey ?? null,
            validated.workItemId ?? null,
            validated.runId ?? null,
            validated.deadlineAt,
            validated.createdAt,
          );

        if (res.changes === 1) {
          return { wait: validated, created: true };
        }

        const raced = readByDedupKey(validated.dedupKey) ?? readByWaitId(validated.waitId);
        if (raced !== undefined) {
          return { wait: waitFromRow(raced), created: false };
        }
        return { wait: validated, created: true };
      }),

    getDurableWait: (waitId) =>
      Effect.sync(() => {
        const row = readByWaitId(waitId);
        return row !== undefined ? waitFromRow(row) : undefined;
      }),

    getDurableWaitByDedupKey: (dedupKey) =>
      Effect.sync(() => {
        const row = readByDedupKey(dedupKey);
        return row !== undefined ? waitFromRow(row) : undefined;
      }),

    listDurableWaits: (filter) =>
      Effect.sync(() => {
        const clauses: string[] = [];
        const params: Array<string | number> = [];
        if (filter?.status !== undefined) {
          clauses.push("status = ?");
          params.push(filter.status);
        }
        if (filter?.eventName !== undefined) {
          clauses.push("event_name = ?");
          params.push(filter.eventName);
        }
        if (filter?.entityKey !== undefined) {
          clauses.push("entity_key = ?");
          params.push(filter.entityKey);
        }
        if (filter?.workItemId !== undefined) {
          clauses.push("work_item_id = ?");
          params.push(filter.workItemId);
        }
        if (filter?.runId !== undefined) {
          clauses.push("run_id = ?");
          params.push(filter.runId);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = db
          .query(`SELECT ${WAIT_COLS} FROM durable_waits ${where} ORDER BY created_at ASC, wait_id ASC`)
          .all(...params) as DurableWaitDbRow[];
        return rows.map(waitFromRow);
      }),

    resolveDurableWaitEvent: (input) =>
      Effect.gen(function* () {
        if (input.waitId === undefined && input.dedupKey === undefined) {
          return yield* Effect.fail(
            new WaitValidationError({
              message: "deliverEvent requires either waitId or dedupKey.",
            }),
          );
        }
        if (input.wakeupId !== undefined && input.wakeupId.trim().length === 0) {
          return yield* Effect.fail(
            new WaitValidationError({
              message: "wakeupId must be a non-empty string when provided.",
            }),
          );
        }

        const existingRow =
          input.waitId !== undefined
            ? readByWaitId(input.waitId)
            : readByDedupKey(input.dedupKey!);
        if (existingRow === undefined) {
          return yield* Effect.fail(
            new WaitNotFoundError({
              ...(input.waitId !== undefined ? { waitId: input.waitId } : {}),
              ...(input.dedupKey !== undefined ? { dedupKey: input.dedupKey } : {}),
              message: `DurableWait not found (waitId=${input.waitId ?? "n/a"}, dedupKey=${input.dedupKey ?? "n/a"}).`,
            }),
          );
        }

        const existing = waitFromRow(existingRow);
        if (existing.status !== "pending") {
          return { delivered: false, alreadyResolved: true, wait: existing };
        }

        const payloadJson =
          input.payload !== undefined ? JSON.stringify(input.payload) : null;
        const res = db
          .query(
            `UPDATE durable_waits
                SET status = 'resolved_event', payload_json = ?, wakeup_id = ?, resolved_at = ?
              WHERE wait_id = ? AND status = 'pending'`,
          )
          .run(payloadJson, input.wakeupId ?? null, input.resolvedAt, existing.waitId);

        const latest = readByWaitId(existing.waitId);
        const latestWait = latest !== undefined ? waitFromRow(latest) : existing;
        return {
          delivered: res.changes === 1,
          alreadyResolved: res.changes === 0,
          wait: latestWait,
        };
      }),

    resolveDurableWaitDeadline: (waitId, resolvedAt) =>
      Effect.gen(function* () {
        const existingRow = readByWaitId(waitId);
        if (existingRow === undefined) {
          return yield* Effect.fail(
            new WaitNotFoundError({
              waitId,
              message: `DurableWait "${waitId}" not found.`,
            }),
          );
        }
        db.query(
          `UPDATE durable_waits
              SET status = 'resolved_deadline', resolved_at = ?
            WHERE wait_id = ? AND status = 'pending'`,
        ).run(resolvedAt, waitId);
        const latest = readByWaitId(waitId);
        return latest !== undefined ? waitFromRow(latest) : waitFromRow(existingRow);
      }),

    cancelDurableWait: (waitId, resolvedAt) =>
      Effect.gen(function* () {
        const existingRow = readByWaitId(waitId);
        if (existingRow === undefined) {
          return yield* Effect.fail(
            new WaitNotFoundError({
              waitId,
              message: `DurableWait "${waitId}" not found.`,
            }),
          );
        }
        const existing = waitFromRow(existingRow);
        if (existing.status !== "pending") {
          return { cancelled: false, alreadyResolved: true, wait: existing };
        }
        const res = db
          .query(
            `UPDATE durable_waits
                SET status = 'cancelled', resolved_at = ?
              WHERE wait_id = ? AND status = 'pending'`,
          )
          .run(resolvedAt, waitId);
        const latest = readByWaitId(waitId);
        const latestWait = latest !== undefined ? waitFromRow(latest) : existing;
        return {
          cancelled: res.changes === 1,
          alreadyResolved: res.changes === 0,
          wait: latestWait,
        };
      }),
  };
}

// ─── WaitService Factory & Live Layer ───

function emitWaitFact(
  wait: DurableWait,
  action: "registered" | "woken" | "deduped" | "expired" | "cancelled",
  timestamp: number,
  reason?: string,
): Effect.Effect<void, never, never> {
  return emitBotFact({
    _tag: "WaitServiceFact",
    ...(wait.runId !== undefined ? { runId: wait.runId } : {}),
    waitId: wait.waitId,
    dedupKey: wait.dedupKey,
    eventName: wait.eventName,
    ...(wait.workItemId !== undefined ? { workItemId: wait.workItemId } : {}),
    action,
    deadlineAt: wait.deadlineAt,
    ...(wait.wakeupId !== undefined ? { wakeupId: wait.wakeupId } : {}),
    ...(reason !== undefined ? { reason } : {}),
    timestamp,
  });
}

/**
 * Construct a unified {@link WaitServiceApi} backed by the supplied
 * {@link DurableWaitStore} (typically the C1 {@link RunStore}).
 */
export function makeWaitService(store: DurableWaitStore): WaitServiceApi {
  const waiters = new Map<string, Set<Deferred.Deferred<DurableWait>>>();

  const notifyWaiters = (wait: DurableWait): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      const pending = waiters.get(wait.waitId);
      if (pending === undefined) return;
      waiters.delete(wait.waitId);
      for (const deferred of pending) {
        yield* Deferred.succeed(deferred, wait);
      }
    });

  const resolveDeadlineAt = (
    input: AwaitWaitInput,
    now: number,
  ): Effect.Effect<number, WaitValidationError> => {
    if (input.deadlineAt !== undefined) {
      if (!Number.isFinite(input.deadlineAt)) {
        return Effect.fail(
          new WaitValidationError({
            message: `deadlineAt must be a finite epoch-ms timestamp (received ${String(input.deadlineAt)}).`,
          }),
        );
      }
      return Effect.succeed(input.deadlineAt);
    }
    if (input.timeoutMs !== undefined) {
      if (!Number.isFinite(input.timeoutMs) || input.timeoutMs < 0) {
        return Effect.fail(
          new WaitValidationError({
            message: `timeoutMs must be a finite number >= 0 (received ${String(input.timeoutMs)}).`,
          }),
        );
      }
      return Effect.succeed(now + input.timeoutMs);
    }
    return Effect.fail(
      new WaitValidationError({
        message: "awaitWait/registerWait requires either deadlineAt or timeoutMs.",
      }),
    );
  };

  const registerInternal = (
    input: AwaitWaitInput,
  ): Effect.Effect<
    { readonly result: CreateOrGetDurableWaitResult; readonly now: number },
    WaitValidationError
  > =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const deadlineAt = yield* resolveDeadlineAt(input, now);
      const result = yield* store.createOrGetDurableWait({
        waitId: input.waitId ?? randomUUID(),
        dedupKey: input.dedupKey,
        eventName: input.eventName,
        ...(input.entityKey !== undefined ? { entityKey: input.entityKey } : {}),
        ...(input.workItemId !== undefined ? { workItemId: input.workItemId } : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        deadlineAt,
        createdAt: now,
      });
      yield* emitWaitFact(
        result.wait,
        result.created ? "registered" : "deduped",
        now,
        result.created ? undefined : "dedup-key-reused",
      );
      return { result, now };
    });

  return {
    registerWait: (input) =>
      registerInternal(input).pipe(Effect.map(({ result }) => result)),

    awaitWait: (input) =>
      Effect.gen(function* () {
        const {
          result: { wait },
          now,
        } = yield* registerInternal(input);

        // Pre-settled durable replay: already resolved in SQLite
        if (wait.status !== "pending") {
          return toWaitResult(wait);
        }

        const remainingMs = wait.deadlineAt - now;
        if (remainingMs <= 0) {
          const settled = yield* store.resolveDurableWaitDeadline(wait.waitId, now);
          if (settled.status === "resolved_deadline") {
            yield* emitWaitFact(settled, "expired", now, "deadline-elapsed");
          }
          return toWaitResult(settled);
        }

        const deferred = yield* Deferred.make<DurableWait>();
        let bucket = waiters.get(wait.waitId);
        if (bucket === undefined) {
          bucket = new Set();
          waiters.set(wait.waitId, bucket);
        }
        bucket.add(deferred);

        const cleanup = Effect.sync(() => {
          const currentBucket = waiters.get(wait.waitId);
          if (currentBucket !== undefined) {
            currentBucket.delete(deferred);
            if (currentBucket.size === 0) {
              waiters.delete(wait.waitId);
            }
          }
        });

        // Lost-wakeup guard: re-check SQLite after registering the Deferred
        const rechecked = yield* store.getDurableWait(wait.waitId);
        if (rechecked !== undefined && rechecked.status !== "pending") {
          yield* cleanup;
          return toWaitResult(rechecked);
        }

        const deadlineEffect = Effect.sleep(Duration.millis(remainingMs)).pipe(
          Effect.flatMap(() => Clock.currentTimeMillis),
          Effect.flatMap((ts) =>
            store.resolveDurableWaitDeadline(wait.waitId, ts).pipe(
              Effect.tap((settled) =>
                settled.status === "resolved_deadline"
                  ? emitWaitFact(settled, "expired", ts, "deadline-elapsed")
                  : Effect.void,
              ),
            ),
          ),
        );

        const winner = yield* Effect.race(
          Deferred.await(deferred),
          deadlineEffect,
        ).pipe(Effect.ensuring(cleanup));

        return toWaitResult(winner);
      }),

    deliverEvent: (input) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const result = yield* store.resolveDurableWaitEvent({
          ...(input.waitId !== undefined ? { waitId: input.waitId } : {}),
          ...(input.dedupKey !== undefined ? { dedupKey: input.dedupKey } : {}),
          ...(input.payload !== undefined ? { payload: input.payload } : {}),
          ...(input.wakeupId !== undefined ? { wakeupId: input.wakeupId } : {}),
          resolvedAt: now,
        });
        if (result.delivered) {
          yield* emitWaitFact(result.wait, "woken", now);
          yield* notifyWaiters(result.wait);
        } else if (result.alreadyResolved) {
          yield* emitWaitFact(result.wait, "deduped", now, "already-resolved");
        }
        return result;
      }),

    cancelWait: (waitId) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const result = yield* store.cancelDurableWait(waitId, now);
        if (result.cancelled) {
          yield* emitWaitFact(result.wait, "cancelled", now);
          yield* notifyWaiters(result.wait);
        }
        return result;
      }),

    getWait: (waitId) => store.getDurableWait(waitId),
    getWaitByDedupKey: (dedupKey) => store.getDurableWaitByDedupKey(dedupKey),
    listWaits: (filter) => store.listDurableWaits(filter),
  };
}

/** Live Effect Layer providing {@link WaitService} backed by {@link RunStoreService}. */
export const WaitServiceLive: Layer.Layer<WaitService, never, RunStoreService> =
  Layer.effect(
    WaitService,
    Effect.gen(function* () {
      const runStore = yield* RunStoreService;
      return makeWaitService(runStore);
    }),
  );

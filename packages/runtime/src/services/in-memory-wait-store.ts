/**
 * in-memory-wait-store.ts — Map-backed {@link DurableWaitStore} for the
 * in-memory RunStore. Mirrors the SQLite `makeDurableWaitStore` semantics
 * (dedup by `dedupKey`, at-most-once event delivery, settled waits never
 * change) with no database. State lives for the life of the store instance.
 */
import { Effect } from "effect";
import {
  decodeWait,
  WaitNotFoundError,
  WaitValidationError,
  type DurableWait,
  type DurableWaitStore,
} from "./wait-service.js";

/** Copy a wait, round-tripping its payload through JSON like the SQLite column does. */
const snapshot = (wait: DurableWait): DurableWait => {
  if (wait.payload === undefined) return { ...wait };
  return { ...wait, payload: JSON.parse(JSON.stringify(wait.payload)) as unknown };
};

/** Construct the {@link DurableWaitStore} operations over an in-process map. */
export function makeInMemoryWaitStore(): DurableWaitStore {
  const byWaitId = new Map<string, DurableWait>();
  const byDedupKey = new Map<string, DurableWait>();

  const put = (wait: DurableWait): void => {
    byWaitId.set(wait.waitId, wait);
    byDedupKey.set(wait.dedupKey, wait);
  };

  const notFound = (waitId?: string, dedupKey?: string): WaitNotFoundError =>
    new WaitNotFoundError({
      ...(waitId !== undefined ? { waitId } : {}),
      ...(dedupKey !== undefined ? { dedupKey } : {}),
      message: `DurableWait not found (waitId=${waitId ?? "n/a"}, dedupKey=${dedupKey ?? "n/a"}).`,
    });

  /** Move a pending wait to `status`; returns whether this call settled it. */
  const settle = (
    wait: DurableWait,
    status: "resolved_event" | "resolved_deadline" | "cancelled",
    resolvedAt: number,
    extra: { readonly payload?: unknown; readonly wakeupId?: string } = {},
  ): { readonly wait: DurableWait; readonly changed: boolean } => {
    if (wait.status !== "pending") return { wait, changed: false };
    const next: DurableWait = {
      ...wait,
      status,
      resolvedAt,
      ...(extra.payload !== undefined ? { payload: JSON.parse(JSON.stringify(extra.payload)) as unknown } : {}),
      ...(extra.wakeupId !== undefined ? { wakeupId: extra.wakeupId } : {}),
    };
    put(next);
    return { wait: next, changed: true };
  };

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
        const existing = byDedupKey.get(validated.dedupKey);
        if (existing !== undefined) return { wait: snapshot(existing), created: false };
        // A reused waitId under a new dedupKey leaves the existing row in place (SQLite INSERT OR IGNORE).
        const sameId = byWaitId.get(validated.waitId);
        if (sameId !== undefined) return { wait: snapshot(sameId), created: false };
        put(validated);
        return { wait: snapshot(validated), created: true };
      }),

    getDurableWait: (waitId) =>
      Effect.sync(() => {
        const wait = byWaitId.get(waitId);
        return wait !== undefined ? snapshot(wait) : undefined;
      }),

    getDurableWaitByDedupKey: (dedupKey) =>
      Effect.sync(() => {
        const wait = byDedupKey.get(dedupKey);
        return wait !== undefined ? snapshot(wait) : undefined;
      }),

    listDurableWaits: (filter) =>
      Effect.sync(() =>
        [...byWaitId.values()]
          .filter(
            (w) =>
              (filter?.status === undefined || w.status === filter.status) &&
              (filter?.eventName === undefined || w.eventName === filter.eventName) &&
              (filter?.entityKey === undefined || w.entityKey === filter.entityKey) &&
              (filter?.workItemId === undefined || w.workItemId === filter.workItemId) &&
              (filter?.runId === undefined || w.runId === filter.runId),
          )
          .sort((a, b) => a.createdAt - b.createdAt || (a.waitId < b.waitId ? -1 : a.waitId > b.waitId ? 1 : 0))
          .map(snapshot),
      ),

    resolveDurableWaitEvent: (input) =>
      Effect.gen(function* () {
        if (input.waitId === undefined && input.dedupKey === undefined) {
          return yield* Effect.fail(new WaitValidationError({ message: "deliverEvent requires either waitId or dedupKey." }));
        }
        if (input.wakeupId !== undefined && input.wakeupId.trim().length === 0) {
          return yield* Effect.fail(new WaitValidationError({ message: "wakeupId must be a non-empty string when provided." }));
        }
        const existing = input.waitId !== undefined ? byWaitId.get(input.waitId) : byDedupKey.get(input.dedupKey ?? "");
        if (existing === undefined) return yield* Effect.fail(notFound(input.waitId, input.dedupKey));
        if (existing.status !== "pending") {
          return { delivered: false, alreadyResolved: true, wait: snapshot(existing) };
        }
        const { wait, changed } = settle(existing, "resolved_event", input.resolvedAt, {
          payload: input.payload,
          wakeupId: input.wakeupId,
        });
        return { delivered: changed, alreadyResolved: !changed, wait: snapshot(wait) };
      }),

    resolveDurableWaitDeadline: (waitId, resolvedAt) =>
      Effect.gen(function* () {
        const existing = byWaitId.get(waitId);
        if (existing === undefined) {
          return yield* Effect.fail(new WaitNotFoundError({ waitId, message: `DurableWait "${waitId}" not found.` }));
        }
        return snapshot(settle(existing, "resolved_deadline", resolvedAt).wait);
      }),

    cancelDurableWait: (waitId, resolvedAt) =>
      Effect.gen(function* () {
        const existing = byWaitId.get(waitId);
        if (existing === undefined) {
          return yield* Effect.fail(new WaitNotFoundError({ waitId, message: `DurableWait "${waitId}" not found.` }));
        }
        if (existing.status !== "pending") {
          return { cancelled: false, alreadyResolved: true, wait: snapshot(existing) };
        }
        const { wait, changed } = settle(existing, "cancelled", resolvedAt);
        return { cancelled: changed, alreadyResolved: !changed, wait: snapshot(wait) };
      }),
  };
}

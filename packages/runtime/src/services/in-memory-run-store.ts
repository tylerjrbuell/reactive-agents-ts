/**
 * in-memory-run-store.ts — RunStore held in process memory, no database.
 *
 * Same contract as the SQLite `RunStoreLive` (the shared `runRunStoreContract`
 * suite runs against both): for tests, serverless and multi-replica hosts that
 * keep run state elsewhere, and as the reference an external adapter
 * (Postgres, Redis) is checked against. State lives as long as the store
 * instance; each `InMemoryRunStoreLive` build starts empty. The ledger-facts
 * and durable-wait parts live in sibling files.
 *
 * SQLite behaviours mirrored on purpose: `createRun` replaces the run row
 * (status back to `running`, stop summary cleared) but keeps its checkpoints;
 * a run is `resumable` by the same rule (`NOT_RESUMABLE`); a tool effect
 * settles only from `executing`; prune touches `completed` runs only.
 */
import { Effect, Layer } from "effect";
import { isRunOrigin, type RunOrigin } from "@reactive-agents/core";
import { parseToolPosture } from "../engine/execute-run-config.js";
import type { ToolPosture } from "../chat/todo-seed.js";
import { parseLoopStopSummary, stopKindOf } from "../loop-stop-summary.js";
import { makeInMemoryRunLedgerFactsStore } from "./in-memory-run-ledger-facts.js";
import { makeInMemoryWaitStore } from "./in-memory-wait-store.js";
import { makeInMemorySessionEntryStore } from "./in-memory-session-entry-store.js";
import { resolveRetention } from "./run-store-retention.js";
import {
  NOT_RESUMABLE,
  RunStoreService,
  type ApprovalRecord,
  type CheckpointRecord,
  type InteractionRecord,
  type RunEventRecord,
  type RunRecord,
  type RunStatus,
  type RunStore,
  type ToolEffectRow,
} from "./run-store.js";

const DAY_MS = 86_400_000;

interface RunRow {
  readonly runId: string;
  readonly agentId: string;
  readonly task: string;
  readonly status: RunStatus;
  readonly configHash: string;
  readonly updatedAt: number;
  readonly userId?: string;
  readonly orgId?: string;
  readonly forkedFrom?: string;
  readonly forkedAtIteration?: number;
  readonly continuedFrom?: string;
  readonly workspace?: string;
  readonly modelOverride?: string;
  readonly toolPosture?: ToolPosture;
  readonly origin?: RunOrigin;
  /** JSON of the stop summary, parsed on read exactly like the SQLite column. */
  readonly loopStopJson?: string;
}

/** A row plus the time and order it was written (tie-break for same-millisecond writes). */
interface Stamped<T> {
  readonly value: T;
  readonly createdAt: number;
  readonly order: number;
}

/** Options for {@link makeInMemoryRunStore}. */
export interface InMemoryRunStoreOptions {
  /** Clock in epoch ms. Default `Date.now`. Inject to test retention by age. */
  readonly now?: () => number;
}

/**
 * Create an empty in-memory {@link RunStore}.
 *
 * @param options - Optional clock injection.
 * @returns A fresh store; nothing is shared between calls.
 */
export function makeInMemoryRunStore(options: InMemoryRunStoreOptions = {}): RunStore {
  const now = options.now ?? ((): number => Date.now());
  let order = 0;
  const nextOrder = (): number => ++order;

  const runs = new Map<string, RunRow>();
  const checkpoints = new Map<string, Map<number, CheckpointRecord>>();
  const approvals = new Map<string, Map<string, Stamped<ApprovalRecord>>>();
  const events = new Map<string, Map<number, RunEventRecord>>();
  const interactions = new Map<string, Map<string, Stamped<InteractionRecord>>>();
  const effects = new Map<string, Map<string, Stamped<ToolEffectRow>>>();

  /** The per-run bucket in `table`, created on first write. */
  const bucket = <K, V>(table: Map<string, Map<K, V>>, runId: string): Map<K, V> => {
    const existing = table.get(runId);
    if (existing !== undefined) return existing;
    const created = new Map<K, V>();
    table.set(runId, created);
    return created;
  };

  /** Replace-or-insert, moving a replaced key to the end like a SQLite REPLACE. */
  const upsert = <K, V>(map: Map<K, V>, key: K, value: V): void => {
    map.delete(key);
    map.set(key, value);
  };

  const touch = (runId: string, updatedAt: number): void => {
    const row = runs.get(runId);
    if (row !== undefined) runs.set(runId, { ...row, updatedAt });
  };

  const recordOf = (row: RunRow): RunRecord => {
    const stop = parseLoopStopSummary(row.loopStopJson ?? null);
    const loopStop = stop !== undefined && stopKindOf(stop) === "loop" ? stop : undefined;
    const hasCheckpoint = (checkpoints.get(row.runId)?.size ?? 0) > 0;
    const resumable = stop !== undefined || (hasCheckpoint && !NOT_RESUMABLE.has(row.status));
    return {
      runId: row.runId,
      agentId: row.agentId,
      task: row.task,
      status: row.status,
      configHash: row.configHash,
      updatedAt: row.updatedAt,
      userId: row.userId,
      orgId: row.orgId,
      forkedFrom: row.forkedFrom,
      forkedAtIteration: row.forkedAtIteration,
      ...(row.continuedFrom !== undefined ? { continuedFrom: row.continuedFrom } : {}),
      workspace: row.workspace,
      ...(row.modelOverride !== undefined ? { modelOverride: row.modelOverride } : {}),
      ...(row.toolPosture !== undefined ? { toolPosture: row.toolPosture } : {}),
      ...(row.origin !== undefined ? { origin: row.origin } : {}),
      ...(loopStop !== undefined ? { loopStop } : {}),
      ...(stop !== undefined ? { stop } : {}),
      ...(resumable ? { resumable: true } : {}),
    };
  };

  const checkpointBelow = (runId: string, maxIteration: number): CheckpointRecord | undefined => {
    let best: CheckpointRecord | undefined;
    for (const cp of checkpoints.get(runId)?.values() ?? []) {
      if (cp.iteration <= maxIteration && (best === undefined || cp.iteration > best.iteration)) best = cp;
    }
    return best === undefined ? undefined : { ...best };
  };

  /** Newest pending row of a bucket (latest `createdAt`, then latest write). */
  const newestPending = <T extends { readonly status: string }>(
    rows: Map<string, Stamped<T>> | undefined,
  ): T | undefined =>
    [...(rows?.values() ?? [])]
      .filter((r) => r.value.status === "pending")
      .sort((a, b) => b.createdAt - a.createdAt || b.order - a.order)[0]?.value;

  const setStop = (runId: string, json: string): Effect.Effect<void, never> =>
    Effect.sync(() => {
      const row = runs.get(runId);
      if (row !== undefined) runs.set(runId, { ...row, loopStopJson: json, updatedAt: now() });
    });

  const settleApproval = (
    runId: string,
    gateId: string,
    status: "approved" | "denied",
    reason: string | undefined,
  ): boolean => {
    const rows = approvals.get(runId);
    const row = rows?.get(gateId);
    if (rows === undefined || row === undefined || row.value.status !== "pending") return false;
    rows.set(gateId, {
      ...row,
      value: { ...row.value, status, ...(reason !== undefined ? { reason } : {}) },
    });
    return true;
  };

  const settleInteraction = (runId: string, interactionId: string, valueJson: string): boolean => {
    const rows = interactions.get(runId);
    const row = rows?.get(interactionId);
    if (rows === undefined || row === undefined || row.value.status !== "pending") return false;
    rows.set(interactionId, { ...row, value: { ...row.value, status: "answered", valueJson } });
    return true;
  };

  const dropRun = (runId: string): void => {
    for (const table of [checkpoints, approvals, events, interactions, effects]) table.delete(runId);
    runs.delete(runId);
  };

  return {
    ...makeInMemoryRunLedgerFactsStore(
      {
        settleApproval: (runId, gateId, status, reason) => void settleApproval(runId, gateId, status, reason),
        settleInteraction: (runId, interactionId, valueJson) => void settleInteraction(runId, interactionId, valueJson),
      },
      now,
    ),
    ...makeInMemoryWaitStore(),
    ...makeInMemorySessionEntryStore(),

    prune: (policy) =>
      Effect.sync(() => {
        const p = resolveRetention(policy);
        const completed = [...runs.values()]
          .filter((r) => r.status === "completed")
          .sort((a, b) => b.updatedAt - a.updatedAt || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
        const cutoff = p.maxAgeDays > 0 ? now() - p.maxAgeDays * DAY_MS : undefined;
        const doomed: string[] = [];
        const kept: string[] = [];
        completed.forEach((r, i) => {
          const overCount = p.keepCompleted > 0 && i >= p.keepCompleted;
          const tooOld = cutoff !== undefined && r.updatedAt < cutoff;
          (overCount || tooOld ? doomed : kept).push(r.runId);
        });
        doomed.forEach(dropRun);
        let compacted = 0;
        if (p.compactCheckpoints) {
          for (const id of kept) {
            const cps = checkpoints.get(id);
            const top = cps === undefined ? undefined : Math.max(...cps.keys());
            let dropped = 0;
            for (const iteration of [...(cps?.keys() ?? [])]) {
              if (top !== undefined && iteration < top) {
                cps?.delete(iteration);
                dropped++;
              }
            }
            const droppedEffects = effects.get(id)?.size ?? 0;
            effects.delete(id);
            if (dropped > 0 || droppedEffects > 0) compacted++;
          }
        }
        return { runsDeleted: doomed.length, runsCompacted: compacted };
      }),

    createRun: ({ runId, agentId, task, configHash, userId, orgId, forkedFrom, forkedAtIteration, continuedFrom, workspace, modelOverride, toolPosture, origin }) =>
      Effect.sync(() => {
        const parsedPosture = parseToolPosture(toolPosture);
        const parsedOrigin = isRunOrigin(origin) ? origin : undefined;
        upsert(runs, runId, {
          runId,
          agentId,
          task,
          status: "running",
          configHash,
          updatedAt: now(),
          ...(userId !== undefined ? { userId } : {}),
          ...(orgId !== undefined ? { orgId } : {}),
          ...(forkedFrom !== undefined ? { forkedFrom } : {}),
          ...(forkedAtIteration !== undefined ? { forkedAtIteration } : {}),
          ...(continuedFrom !== undefined ? { continuedFrom } : {}),
          ...(workspace !== undefined ? { workspace } : {}),
          ...(modelOverride !== undefined ? { modelOverride } : {}),
          ...(parsedPosture !== undefined ? { toolPosture: parsedPosture } : {}),
          ...(parsedOrigin !== undefined ? { origin: parsedOrigin } : {}),
        });
      }),

    setStatus: (runId, status) =>
      Effect.sync(() => {
        const row = runs.get(runId);
        if (row !== undefined) runs.set(runId, { ...row, status, updatedAt: now() });
      }),

    setLoopStop: (runId, summary) => setStop(runId, JSON.stringify({ ...summary, kind: summary.kind ?? "loop" })),

    setStop: (runId, summary) => setStop(runId, JSON.stringify(summary)),

    putCheckpoint: (runId, iteration, stateJson) =>
      Effect.sync(() => {
        const ts = now();
        bucket(checkpoints, runId).set(iteration, { iteration, stateJson, createdAt: ts });
        touch(runId, ts);
      }),

    latestCheckpoint: (runId) => Effect.sync(() => checkpointBelow(runId, Number.POSITIVE_INFINITY)),

    checkpointAt: (runId, iteration) => Effect.sync(() => checkpointBelow(runId, iteration)),

    getRun: (runId) =>
      Effect.sync(() => {
        const row = runs.get(runId);
        return row !== undefined ? recordOf(row) : undefined;
      }),

    listRuns: (filter) =>
      Effect.sync(() =>
        [...runs.values()]
          .filter(
            (r) =>
              (filter?.status === undefined || r.status === filter.status) &&
              (filter?.userId === undefined || r.userId === filter.userId),
          )
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map(recordOf),
      ),

    putApproval: ({ runId, gateId, toolName, argsJson }) =>
      Effect.sync(() => {
        upsert(bucket(approvals, runId), gateId, {
          value: { runId, gateId, toolName, argsJson, status: "pending" },
          createdAt: now(),
          order: nextOrder(),
        });
      }),

    getPendingApproval: (runId) => Effect.sync(() => {
      const found = newestPending(approvals.get(runId));
      return found === undefined ? undefined : { ...found };
    }),

    decideApproval: (runId, gateId, status, reason) =>
      Effect.sync(() => settleApproval(runId, gateId, status, reason)),

    appendRunEvent: (runId, seq, eventJson) =>
      Effect.sync(() => {
        upsert(bucket(events, runId), seq, { seq, eventJson, createdAt: now() });
      }),

    listRunEvents: (runId, afterSeq) =>
      Effect.sync(() =>
        [...(events.get(runId)?.values() ?? [])]
          .filter((e) => afterSeq === undefined || e.seq > afterSeq)
          .sort((a, b) => a.seq - b.seq)
          .map((e) => ({ ...e })),
      ),

    nextEventSeq: (runId) => Effect.sync(() => Math.max(0, ...(events.get(runId)?.keys() ?? [])) + 1),

    putInteraction: ({ runId, interactionId, kind, schemaJson, prompt }) =>
      Effect.sync(() => {
        upsert(bucket(interactions, runId), interactionId, {
          value: { runId, interactionId, kind, schemaJson, prompt, status: "pending" },
          createdAt: now(),
          order: nextOrder(),
        });
      }),

    getPendingInteraction: (runId) => Effect.sync(() => {
      const found = newestPending(interactions.get(runId));
      return found === undefined ? undefined : { ...found };
    }),

    decideInteraction: (runId, interactionId, valueJson) =>
      Effect.sync(() => settleInteraction(runId, interactionId, valueJson)),

    putToolEffect: ({ runId, effectId, toolName, toolCallId, iteration, argsJson }) =>
      Effect.sync(() => {
        const createdAt = now();
        upsert(bucket(effects, runId), effectId, {
          value: { runId, effectId, toolName, toolCallId, iteration, argsJson, status: "executing", createdAt },
          createdAt,
          order: nextOrder(),
        });
      }),

    updateToolEffectOutcome: ({ runId, effectId, status, resultContent, errorText, interruptKind }) =>
      Effect.sync(() => {
        const rows = effects.get(runId);
        const row = rows?.get(effectId);
        if (rows === undefined || row === undefined || row.value.status !== "executing") return false;
        const { runId: r, effectId: e, toolName, toolCallId, iteration, argsJson, createdAt } = row.value;
        rows.set(effectId, {
          ...row,
          value: {
            runId: r, effectId: e, toolName, toolCallId, iteration, argsJson, status,
            ...(status === "succeeded" && resultContent !== undefined ? { resultContent } : {}),
            ...(status === "failed" && errorText !== undefined ? { errorText } : {}),
            ...(status === "interrupted" && interruptKind !== undefined ? { interruptKind } : {}),
            createdAt,
            committedAt: now(),
          },
        });
        return true;
      }),

    listToolEffects: (runId) =>
      Effect.sync(() =>
        [...(effects.get(runId)?.values() ?? [])]
          .sort((a, b) => a.createdAt - b.createdAt || a.value.iteration - b.value.iteration || a.order - b.order)
          .map((r) => ({ ...r.value })),
      ),
  };
}

/**
 * Layer providing a fresh, empty in-memory {@link RunStoreService}. Each build
 * is isolated: nothing persists past the layer, and nothing touches the disk.
 */
export const InMemoryRunStoreLive: Layer.Layer<RunStoreService> = Layer.sync(RunStoreService, () =>
  makeInMemoryRunStore(),
);

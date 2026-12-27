/**
 * run-store-layer.ts — the one place that decides which `RunStore` backs a
 * durable run: a caller-supplied store (`.withDurableRuns({ store })`) or the
 * default SQLite file at `dbPath`.
 *
 * Every durable read and write (run, runStream, resumeRun, fork, listRuns,
 * approvals, server endpoints and journal, loop-stop-resume) builds its layer
 * through {@link runStoreLayerFor}, so a supplied store never opens or creates
 * `<dir>/runs.db`.
 */
import { join } from "node:path";
import { Layer } from "effect";
import { RunStoreLive, RunStoreService, type RunStore } from "./run-store.js";

/** Where a durable run's state lives: the SQLite file at `dbPath`, or `store` when supplied. */
export interface DurableStoreRef {
  /** Path of the default SQLite `runs.db`; unused when `store` is set. */
  readonly dbPath: string;
  /** A caller-supplied `RunStore` (in-memory, Postgres, Redis...). Wins over `dbPath`. */
  readonly store?: RunStore;
}

/** Every `RunStore` method. The `Record` type makes the compiler flag a method added to the interface but missing here. */
const RUN_STORE_METHODS: Record<keyof RunStore, true> = {
  createRun: true, setStatus: true, setLoopStop: true, setStop: true, putCheckpoint: true, latestCheckpoint: true,
  checkpointAt: true, getRun: true, listRuns: true, putApproval: true, getPendingApproval: true, decideApproval: true,
  appendRunEvent: true, listRunEvents: true, nextEventSeq: true, putInteraction: true, getPendingInteraction: true,
  decideInteraction: true, putToolEffect: true, updateToolEffectOutcome: true, listToolEffects: true, prune: true,
  createWorkItem: true, getWorkItem: true, listWorkItems: true, transitionWorkItem: true, listWorkItemTransitions: true,
  openDecisionGate: true, getDecisionGate: true, getActiveDecisionGate: true, listDecisionGates: true,
  answerDecisionGate: true, cancelDecisionGate: true, recordStimulusEvaluated: true, listStimulusEvaluations: true,
  createOrGetDurableWait: true, getDurableWait: true, getDurableWaitByDedupKey: true, listDurableWaits: true,
  resolveDurableWaitEvent: true, resolveDurableWaitDeadline: true, cancelDurableWait: true,
  appendSessionEntry: true, getSessionEntry: true, listSessionEntries: true, getSessionChain: true,
  forkSessionEntries: true, saveSessionSnapshot: true, getLatestSessionSnapshot: true, deleteSessionEntries: true,
};

/** The `RunStore` methods `candidate` lacks (not a function); empty when it is a complete store. */
export const missingRunStoreMethods = (candidate: unknown): readonly string[] =>
  Object.keys(RUN_STORE_METHODS).filter(
    (method) => typeof (typeof candidate === "object" && candidate !== null ? Reflect.get(candidate, method) : undefined) !== "function",
  );

/** The {@link DurableStoreRef} of an agent's durable config: `<dir>/runs.db`, plus its supplied `store` if any. */
export const durableStoreRef = (cfg: { readonly dir: string; readonly store?: RunStore | undefined }): DurableStoreRef => ({
  dbPath: join(cfg.dir, "runs.db"),
  ...(cfg.store !== undefined ? { store: cfg.store } : {}),
});

/** The `RunStoreService` layer for `ref`: the supplied `store`, else `RunStoreLive(dbPath)`. */
export const runStoreLayerFor = (ref: DurableStoreRef): Layer.Layer<RunStoreService> =>
  ref.store !== undefined ? Layer.succeed(RunStoreService, ref.store) : RunStoreLive(ref.dbPath);

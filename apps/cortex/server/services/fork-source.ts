/**
 * Where a Fork of a desk run restarts from: the run's durable checkpoint.
 *
 * Cortex does not keep its own copy of a run's state. A desk run built with durable runs (Cortex's
 * default) checkpoints every iteration into the framework's run store (`<durable dir>/runs.db`),
 * and `agent.fork(durableRunId, { at })` restarts a NEW run from the checkpoint at or below `at`.
 * This module finds that durable record for a Cortex run and that checkpoint, and says in plain
 * words why a run cannot be forked (durable runs were off, the store is gone, no checkpoint that
 * early). It reads the store; it never writes it.
 */
import { existsSync } from "node:fs";
import { Effect } from "effect";
import { listDurableRuns, RunStoreLive, RunStoreService } from "@reactive-agents/runtime";
import { CortexError } from "../errors.js";
import type { RunSummary } from "../types.js";
import { durableRunsDbPath, isDurableBuild, type CrashedRun } from "./crashed-runs.js";
import type { LaunchParams } from "./runner-service.js";
import { pickForkSource } from "./run-lineage.js";

/** Whether (and up to which iteration) a run can be forked. */
export type ForkPoints =
  | { readonly available: true; readonly latestIteration: number }
  | { readonly available: false; readonly reason: string };

const fail = (message: string) => Effect.fail(new CortexError({ message }));

/**
 * Why a Fork at framework checkpoint `at` (0-based) found nothing, in the run view's 1-based
 * iteration numbers (the drawer says "Fork from iteration 2" for checkpoint 1). Runs made before
 * the framework kept every checkpoint by default (`compactCheckpoints: false`, runtime c8915b71b)
 * hold only their last one.
 */
export const noCheckpointMessage = (at: number): string =>
  `No saved state at or before iteration ${at + 1}. Runs made by an older version keep only their last iteration; fork a newer run.`;

/** The run's durable record, or a plain-words reason there is none. */
const durableRecordOf = (run: RunSummary, launch: LaunchParams, home?: string) =>
  Effect.gen(function* () {
    if (!isDurableBuild(launch)) return yield* fail("This run did not checkpoint (durable runs were off), so there is nothing to fork from.");
    const dbPath = durableRunsDbPath(run.agentId, launch.durableRuns?.dir, home);
    if (!existsSync(dbPath)) return yield* fail("This run's checkpoint store is gone, so there is nothing to fork from.");
    const records = (yield* listDurableRuns({ dbPath })).filter((r) => r.agentId === run.agentId);
    const record = pickForkSource(records, { runId: run.runId, prompt: launch.prompt, endedAt: run.completedAt ?? run.startedAt });
    if (!record) return yield* fail("No checkpointed record of this run was found, so there is nothing to fork from.");
    return { dbPath, record };
  });

/** Can this run be forked, and to which iteration? Answers the UI's "Fork from here" affordance. */
export const forkPointsOf = (run: RunSummary, launch: LaunchParams, home?: string): Effect.Effect<ForkPoints> =>
  Effect.gen(function* () {
    const { dbPath, record } = yield* durableRecordOf(run, launch, home);
    const latest = yield* Effect.gen(function* () {
      return yield* (yield* RunStoreService).latestCheckpoint(record.runId);
    }).pipe(Effect.provide(RunStoreLive(dbPath)));
    return latest
      ? ({ available: true, latestIteration: latest.iteration } as const)
      : ({ available: false, reason: "This run recorded no checkpoint." } as const);
  }).pipe(Effect.catchAll((e) => Effect.succeed({ available: false, reason: e.message } as const)));

/** The checkpoint a Fork at `at` restarts from, with the origin as the runner's {@link CrashedRun} shape. */
export interface ForkSource {
  readonly source: CrashedRun;
  /** The iteration of the checkpoint actually used (at or below the requested `at`). */
  readonly iteration: number;
}

/** Resolve the checkpoint at or below `at` for a run, or fail with the reason it cannot be forked. */
export const resolveForkSource = (
  run: RunSummary,
  launch: LaunchParams,
  at: number,
  home?: string,
): Effect.Effect<ForkSource, CortexError> =>
  Effect.gen(function* () {
    const { dbPath, record } = yield* durableRecordOf(run, launch, home);
    const checkpoint = yield* Effect.gen(function* () {
      return yield* (yield* RunStoreService).checkpointAt(record.runId, at);
    }).pipe(Effect.provide(RunStoreLive(dbPath)));
    if (!checkpoint) return yield* fail(noCheckpointMessage(at));
    return {
      iteration: checkpoint.iteration,
      source: {
        runId: run.runId,
        agentId: run.agentId,
        name: run.displayName ?? null,
        startedAt: run.startedAt,
        durableRunId: record.runId,
        checkpointIteration: checkpoint.iteration,
        updatedAt: record.updatedAt,
        launch,
      },
    };
  });

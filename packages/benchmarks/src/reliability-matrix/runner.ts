// File: src/reliability-matrix/runner.ts
//
// Runs the matrix, merges partial refreshes and (de)serialises the receipt.
//
// The honesty rules live here: an unreachable model produces `pending` cells and
// is never executed; a harness failure produces an `error` cell with no pass
// rate; a model that merely fails a task (or times out) is a measured miss.
// A partial refresh never overwrites a measured cell with a non-result.
import { Effect, Either, Schema } from "effect";
import { removeWorkspace } from "./executor.js";
import { RELIABILITY_MATRIX_TASKS } from "./tasks.js";
import {
  MATRIX_FEATURES,
  RECEIPT_SCHEMA_VERSION,
  ReliabilityMatrixError,
  ReliabilityMatrixReceiptSchema,
  type ContextTier,
  type FeatureId,
  type ModelAvailability,
  type ReliabilityCell,
  type ReliabilityMatrixReceipt,
  type ReliabilityModelSpec,
  type ReliabilityRun,
  type ReliabilityTask,
  type TaskExecutionOutcome,
} from "./types.js";

/** Refresh command recorded in a receipt when the caller supplies none. */
export const DEFAULT_REFRESH_COMMAND = "bun run --cwd packages/benchmarks bench:matrix";

/** Inputs for {@link runReliabilityMatrix}. Execution and availability are injected so the runner is testable offline. */
export interface RunMatrixOptions {
  readonly models: readonly ReliabilityModelSpec[];
  /** Feature ids to run; defaults to all six. */
  readonly features?: readonly FeatureId[];
  readonly runsPerCell: number;
  readonly gitSha: string;
  /** The working tree had uncommitted changes; stamped on every measured cell. */
  readonly gitDirty?: boolean;
  /** Context-profile tier the executor forces for every run; stamped on every measured cell. */
  readonly contextTier?: ContextTier;
  readonly frameworkVersion: string;
  /** `YYYY-MM-DD`. */
  readonly date: string;
  /** ISO timestamp stamped on every measured cell. */
  readonly generatedAt: string;
  readonly refreshCommand?: string;
  readonly checkAvailability: (model: ReliabilityModelSpec) => Effect.Effect<ModelAvailability>;
  readonly executeTask: (
    model: ReliabilityModelSpec,
    task: ReliabilityTask,
    runIndex: number,
  ) => Effect.Effect<TaskExecutionOutcome, { readonly message: string }>;
  /** Called after each cell settles; lets a CLI print progress. */
  readonly onCell?: (cell: ReliabilityCell) => void;
}

const nonResultCell = (
  model: ReliabilityModelSpec,
  featureId: FeatureId,
  status: "pending" | "error",
  pendingReason: string,
): ReliabilityCell => ({
  modelId: model.id,
  provider: model.provider,
  tier: model.tier,
  featureId,
  status,
  passed: 0,
  total: 0,
  passRate: null,
  runIds: [],
  runs: [],
  pendingReason,
});

const runCell = (
  model: ReliabilityModelSpec,
  task: ReliabilityTask,
  options: RunMatrixOptions,
): Effect.Effect<ReliabilityCell> =>
  Effect.gen(function* () {
    const runs: ReliabilityRun[] = [];
    for (let runIndex = 0; runIndex < options.runsPerCell; runIndex++) {
      const attempt = yield* Effect.either(options.executeTask(model, task, runIndex));
      if (Either.isLeft(attempt)) {
        return nonResultCell(model, task.featureId, "error", attempt.left.message);
      }
      const outcome = attempt.right;
      const grade = task.grade(outcome);
      removeWorkspace(outcome.workspaceDir);
      const timedOut = outcome.timedOut === true;
      runs.push({
        runId: outcome.runId,
        runIndex,
        passed: grade.passed && !timedOut,
        durationMs: outcome.durationMs,
        tokensUsed: outcome.tokensUsed,
        reason: timedOut ? `timed out after ${outcome.durationMs}ms` : grade.reason,
      });
    }
    const passed = runs.filter((r) => r.passed).length;
    const total = runs.length;
    return {
      modelId: model.id,
      provider: model.provider,
      tier: model.tier,
      featureId: task.featureId,
      status: "measured" as const,
      passed,
      total,
      passRate: total === 0 ? null : passed / total,
      runIds: runs.map((r) => r.runId),
      runs,
      meanDurationMs: total === 0 ? 0 : Math.round(runs.reduce((sum, r) => sum + r.durationMs, 0) / total),
      measuredAt: options.generatedAt,
      gitSha: options.gitSha,
      ...(options.gitDirty !== undefined ? { gitDirty: options.gitDirty } : {}),
      ...(options.contextTier !== undefined ? { contextTier: options.contextTier } : {}),
    };
  });

/**
 * Run every selected (model, feature) cell and return the receipt.
 *
 * Models are probed once; an unavailable model yields `pending` cells carrying
 * the probe's reason and is never executed. Runs inside a cell are sequential
 * (local models share one GPU); the first harness failure ends the cell as `error`.
 */
export const runReliabilityMatrix = (options: RunMatrixOptions): Effect.Effect<ReliabilityMatrixReceipt> =>
  Effect.gen(function* () {
    const wanted = new Set<FeatureId>(options.features ?? MATRIX_FEATURES.map((f) => f.id));
    const features = MATRIX_FEATURES.filter((f) => wanted.has(f.id));
    const cells: ReliabilityCell[] = [];

    for (const model of options.models) {
      const availability = yield* options.checkAvailability(model);
      for (const feature of features) {
        const task = RELIABILITY_MATRIX_TASKS.find((t) => t.featureId === feature.id);
        const cell: ReliabilityCell =
          task === undefined
            ? nonResultCell(model, feature.id, "error", `no task defined for ${feature.id}`)
            : availability.available
              ? yield* runCell(model, task, options)
              : nonResultCell(model, feature.id, "pending", availability.reason ?? "model not available");
        cells.push(cell);
        options.onCell?.(cell);
      }
    }

    return {
      schemaVersion: RECEIPT_SCHEMA_VERSION,
      generatedAt: options.generatedAt,
      date: options.date,
      gitSha: options.gitSha,
      frameworkVersion: options.frameworkVersion,
      runsPerCell: options.runsPerCell,
      refreshCommand: options.refreshCommand ?? DEFAULT_REFRESH_COMMAND,
      features,
      models: options.models,
      cells,
    };
  });

const cellKey = (c: Pick<ReliabilityCell, "modelId" | "featureId">): string => `${c.modelId}\u0000${c.featureId}`;

/**
 * Merge a (possibly partial) refresh into a base receipt.
 *
 * An updated cell replaces the base cell only when it is `measured`, or when
 * the base cell has no measurement to lose. Run metadata (date, sha, version)
 * comes from the update; each measured cell keeps its own `measuredAt` and
 * `gitSha`, so a merged matrix never misdates an older measurement.
 */
export const mergeReceipts = (
  base: ReliabilityMatrixReceipt,
  update: ReliabilityMatrixReceipt,
): ReliabilityMatrixReceipt => {
  const byKey = new Map<string, ReliabilityCell>(base.cells.map((c) => [cellKey(c), c]));
  for (const cell of update.cells) {
    const existing = byKey.get(cellKey(cell));
    if (existing === undefined || cell.status === "measured" || existing.status !== "measured") {
      byKey.set(cellKey(cell), cell);
    }
  }

  const models = [...base.models];
  for (const m of update.models) if (!models.some((x) => x.id === m.id)) models.push(m);

  const modelOrder = new Map(models.map((m, i) => [m.id, i]));
  const featureOrder = new Map(MATRIX_FEATURES.map((f, i) => [f.id, i]));
  const cells = [...byKey.values()].sort(
    (a, b) =>
      (modelOrder.get(a.modelId) ?? 0) - (modelOrder.get(b.modelId) ?? 0) ||
      (featureOrder.get(a.featureId) ?? 0) - (featureOrder.get(b.featureId) ?? 0),
  );

  // A header sample size is only honest while every measured cell shares it.
  const sizes = new Set(cells.filter((c) => c.status === "measured").map((c) => c.total));
  const { runsPerCell: _updateRuns, ...updateRest } = update;
  const [onlySize] = [...sizes];
  const runsPerCell = sizes.size === 1 ? onlySize : sizes.size === 0 ? _updateRuns : undefined;

  return {
    ...updateRest,
    ...(runsPerCell !== undefined ? { runsPerCell } : {}),
    features: MATRIX_FEATURES,
    models,
    cells,
  };
};

/** Serialise a receipt as pretty JSON with a trailing newline, validating it first. */
export const encodeReceipt = (receipt: ReliabilityMatrixReceipt): Effect.Effect<string, ReliabilityMatrixError> =>
  Schema.encode(ReliabilityMatrixReceiptSchema)(receipt).pipe(
    Effect.map((encoded) => `${JSON.stringify(encoded, null, 2)}\n`),
    Effect.mapError((e) => new ReliabilityMatrixError({ message: `receipt failed validation: ${e.message}` })),
  );

/** Parse and validate a receipt; fails with {@link ReliabilityMatrixError} on bad JSON or a wrong shape or version. */
export const decodeReceipt = (json: string): Effect.Effect<ReliabilityMatrixReceipt, ReliabilityMatrixError> =>
  Effect.try({
    try: (): unknown => JSON.parse(json),
    catch: (e) => new ReliabilityMatrixError({ message: `receipt is not valid JSON: ${String(e)}` }),
  }).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknown(ReliabilityMatrixReceiptSchema)(raw).pipe(
        Effect.mapError((e) => new ReliabilityMatrixError({ message: `receipt failed validation: ${e.message}` })),
      ),
    ),
  );

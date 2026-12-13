import { Effect, Schema } from "effect";
import { EvalError } from "../errors/errors.js";
import type { DimensionScore, EvalResult, EvalRun } from "../types/eval-result.js";
import {
  DimensionScoreSchema,
  EvalRunSummarySchema,
} from "../types/eval-result.js";
import {
  CaseVerdictSchema,
  CheckBreakdownSchema,
  RubricVerdictSchema,
} from "../types/rubric.js";
import { GradeFieldResultSchema } from "../types/structured-expectation.js";
import type {
  EvalGateCell,
  EvalGateReport,
  EvalGateRun,
  EvalGateRunDimension,
  GateModel,
} from "./types.js";

// ─── JSON Serialization Schema for EvalRun ────────────────────────────────────

const EvalResultJsonSchema = Schema.Struct({
  caseId: Schema.String,
  timestamp: Schema.Union(Schema.String, Schema.DateFromSelf),
  agentConfig: Schema.String,
  scores: Schema.Array(DimensionScoreSchema),
  overallScore: Schema.Number,
  actualOutput: Schema.String,
  latencyMs: Schema.Number,
  costUsd: Schema.Number,
  tokensUsed: Schema.Number,
  stepsExecuted: Schema.Number,
  passed: Schema.Boolean,
  error: Schema.optional(Schema.String),
  fieldResults: Schema.optional(Schema.Array(GradeFieldResultSchema)),
  verdict: Schema.optional(CaseVerdictSchema),
  rubric: Schema.optional(RubricVerdictSchema),
  checks: Schema.optional(Schema.Array(CheckBreakdownSchema)),
});

const EvalRunJsonSchema = Schema.Struct({
  id: Schema.String,
  suiteId: Schema.String,
  timestamp: Schema.Union(Schema.String, Schema.DateFromSelf),
  agentConfig: Schema.String,
  results: Schema.Array(EvalResultJsonSchema),
  summary: EvalRunSummarySchema,
});

function toDate(value: string | Date): Date {
  return value instanceof Date ? value : new Date(value);
}

/**
 * Decode an `EvalRun` loaded from JSON (where timestamps are ISO strings or Date
 * instances) into a typed `EvalRun`.
 *
 * @param raw - Parsed JSON value
 * @returns Effect yielding a validated `EvalRun` or failing with `EvalError`
 */
export const parseEvalRunJson = (raw: unknown): Effect.Effect<EvalRun, EvalError> =>
  Schema.decodeUnknown(EvalRunJsonSchema)(raw).pipe(
    Effect.map((decoded): EvalRun => ({
      id: decoded.id,
      suiteId: decoded.suiteId,
      timestamp: toDate(decoded.timestamp),
      agentConfig: decoded.agentConfig,
      summary: decoded.summary,
      results: decoded.results.map(
        (r): EvalResult => ({
          ...r,
          timestamp: toDate(r.timestamp),
        }),
      ),
    })),
    Effect.mapError(
      (err) =>
        new EvalError({
          message: `Invalid EvalRun JSON: ${String(err)}`,
          cause: err,
        }),
    ),
  );

// ─── Structural Guards ────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Return `true` when `raw` looks like a serialized `EvalRun` object.
 *
 * @param raw - Unknown parsed JSON payload
 */
export function isEvalRunLike(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  return (
    typeof raw["suiteId"] === "string" &&
    typeof raw["agentConfig"] === "string" &&
    Array.isArray(raw["results"]) &&
    isRecord(raw["summary"]) &&
    !Array.isArray(raw["taskReports"])
  );
}

/**
 * Return `true` when `raw` looks like an `EvalGateReport` / `SessionReport` object.
 *
 * @param raw - Unknown parsed JSON payload
 */
export function isEvalGateReportLike(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  return Array.isArray(raw["taskReports"]);
}

// ─── EvalRun → EvalGateReport Adapter ─────────────────────────────────────────

function sampleStddev(values: readonly number[]): number {
  if (values.length <= 1) return 0;
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  const variance =
    values.reduce((sum, x) => sum + (x - avg) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function buildRunDimensions(result: EvalResult): readonly EvalGateRunDimension[] {
  const isInconclusive = result.verdict === "inconclusive";
  const dims: EvalGateRunDimension[] = result.scores.map((s) => ({
    dimension: s.dimension,
    score: s.score,
    ...(s.details !== undefined ? { details: s.details } : {}),
    ...(s.confidence !== undefined ? { confidence: s.confidence } : {}),
    ...(isInconclusive
      ? { scoreState: "inconclusive" as const, inconclusiveReason: "grader-inconclusive" }
      : { scoreState: "measured" as const }),
  }));

  if (!dims.some((d) => d.dimension === "overall")) {
    dims.push({
      dimension: "overall",
      score: result.overallScore,
      ...(isInconclusive
        ? { scoreState: "inconclusive" as const, inconclusiveReason: "grader-inconclusive" }
        : { scoreState: "measured" as const }),
    });
  }

  return dims;
}

/**
 * Convert a single `EvalRun` into `EvalGateCell` rows for the unified C4 report.
 *
 * @param run - Completed `EvalRun`
 * @param options - Optional overrides for `modelTier` (default `"default"`) and `variantId` (default `run.agentConfig`)
 * @returns Array of unified `EvalGateCell` entries
 */
export function evalRunToGateCells(
  run: EvalRun,
  options?: {
    readonly modelTier?: string;
    readonly variantId?: string;
  },
): readonly EvalGateCell[] {
  const tier = options?.modelTier ?? "default";
  const variantId = options?.variantId ?? run.agentConfig;
  return evalRunsToGateReport([run], {
    resolveTier: () => tier,
    resolveVariantId: () => variantId,
  }).taskReports;
}

/**
 * Adapt one or more `EvalRun` objects into the unified C4 `EvalGateReport`.
 * Multiple runs with the same `(caseId, modelTier, variantId)` are automatically
 * pooled into multi-run cells with real run counts and sample standard deviation.
 *
 * @param runs - Completed `EvalRun` records (e.g. baseline and candidate)
 * @param options - Optional tier/variant mappers and report metadata
 * @returns Unified `EvalGateReport` consumable directly by `evaluateLiftGate`
 */
export function evalRunsToGateReport(
  runs: readonly EvalRun[],
  options?: {
    readonly models?: readonly GateModel[];
    readonly gitSha?: string;
    readonly resolveTier?: (run: EvalRun) => string;
    readonly resolveVariantId?: (run: EvalRun) => string;
  },
): EvalGateReport {
  const grouped = new Map<
    string,
    {
      readonly taskId: string;
      readonly modelVariantId: string;
      readonly variantId: string;
      readonly results: EvalResult[];
    }
  >();

  for (const run of runs) {
    const modelVariantId = options?.resolveTier?.(run) ?? "default";
    const variantId = options?.resolveVariantId?.(run) ?? run.agentConfig;
    for (const result of run.results) {
      const key = `${modelVariantId}\u0000${variantId}\u0000${result.caseId}`;
      const existing = grouped.get(key);
      if (existing !== undefined) {
        existing.results.push(result);
      } else {
        grouped.set(key, {
          taskId: result.caseId,
          modelVariantId,
          variantId,
          results: [result],
        });
      }
    }
  }

  const taskReports: EvalGateCell[] = [];
  for (const group of grouped.values()) {
    const gateRuns: EvalGateRun[] = group.results.map((r, runIndex) => ({
      runIndex,
      dimensions: buildRunDimensions(r),
      tokensUsed: r.tokensUsed,
      durationMs: r.latencyMs,
      status: r.error !== undefined ? "error" : "pass",
    }));

    const allDims = new Set<string>();
    for (const r of gateRuns) {
      for (const d of r.dimensions) allDims.add(d.dimension);
    }

    const meanScores: DimensionScore[] = [];
    for (const dim of allDims) {
      const measured = gateRuns
        .flatMap((r) => r.dimensions.filter((d) => d.dimension === dim && d.scoreState !== "inconclusive"))
        .map((d) => d.score);
      const score =
        measured.length > 0
          ? measured.reduce((a, b) => a + b, 0) / measured.length
          : 0;
      meanScores.push({ dimension: dim, score });
    }

    const overallValues = group.results
      .filter((r) => r.verdict !== "inconclusive")
      .map((r) => r.overallScore);
    const meanTokens =
      group.results.length > 0
        ? group.results.reduce((s, r) => s + r.tokensUsed, 0) / group.results.length
        : 0;
    const meanDurationMs =
      group.results.length > 0
        ? group.results.reduce((s, r) => s + r.latencyMs, 0) / group.results.length
        : 0;
    const completed = group.results.filter((r) => r.error === undefined).length;
    const passed = group.results.filter((r) => r.passed).length;
    const allInconclusive =
      group.results.length > 0 &&
      group.results.every((r) => r.verdict === "inconclusive");

    taskReports.push({
      taskId: group.taskId,
      modelVariantId: group.modelVariantId,
      variantId: group.variantId,
      variantLabel: group.variantId,
      runs: gateRuns,
      meanScores,
      variance: sampleStddev(overallValues),
      meanTokens,
      meanDurationMs,
      passRate: group.results.length > 0 ? completed / group.results.length : 0,
      solveRate: group.results.length > 0 ? passed / group.results.length : 0,
      ...(allInconclusive ? { inconclusive: "grader-inconclusive" } : {}),
    });
  }

  return {
    schemaVersion: 1,
    ...(runs[0]?.suiteId !== undefined ? { suiteId: runs[0].suiteId } : {}),
    generatedAt: new Date().toISOString(),
    ...(options?.gitSha !== undefined ? { gitSha: options.gitSha } : {}),
    ...(options?.models !== undefined ? { models: options.models } : {}),
    taskReports,
  };
}

/**
 * Canonical C4 regression gate for Cortex eval sets, backed directly by
 * `@reactive-agents/eval`'s `evaluateGate` (`evaluateLiftGate`) and
 * `DEFAULT_BYO_GATE_POLICY` — sharing the exact same `GateVerdict` schema as
 * `rax eval gate` in CI.
 */
import {
  DEFAULT_BYO_GATE_POLICY,
  decideGateExitCode,
  evaluateGate,
  type EvalGateCell,
  type EvalGateReport,
  type EvalGateRun,
  type EvalGateRunDimension,
  type GateVerdict,
  type LiftPolicy,
} from "@reactive-agents/eval";
import {
  batchResults,
  getSet,
  latestResultsOfSet,
  setTrend,
  type EvalResultRow,
} from "../db/eval-queries.js";
import type { CortexDb } from "../db/toolset-queries.js";

/** Optional request body for `POST /api/evals/sets/:id/gate` and Chat `eval_gate`. */
export interface EvalSetGateOptions {
  readonly baselineBatchId?: string | undefined;
  readonly candidateBatchId?: string | undefined;
  readonly metric?: string | undefined;
  readonly maxRegressionPp?: number | undefined;
  readonly maxTokenOverheadPct?: number | undefined;
  readonly minLiftPp?: number | undefined;
}

/** Billed Tokens per Solve (BTpS) summary comparing baseline vs candidate arms. */
export interface EvalGateBtpsSummary {
  readonly baselineBilledTokens: number;
  readonly candidateBilledTokens: number;
  readonly baselineSolved: number;
  readonly candidateSolved: number;
  readonly baselineBtps: number | null;
  readonly candidateBtps: number | null;
  readonly deltaPct: number | null;
}

/** Response payload returned by `POST /api/evals/sets/:id/gate` and Chat `eval_gate`. */
export interface EvalSetGateResponse {
  readonly setId: string;
  readonly setName: string;
  readonly baselineBatchId: string;
  readonly candidateBatchId: string;
  readonly verdict: GateVerdict;
  readonly exitCode: number;
  readonly policy: LiftPolicy;
  readonly btps: EvalGateBtpsSummary;
  readonly note?: string;
}

export type EvalSetGateOutcome =
  | { readonly ok: true; readonly data: EvalSetGateResponse }
  | { readonly ok: false; readonly status: number; readonly error: string };

const OVERALL_METRIC = "overall";

function resultDimensions(row: EvalResultRow): EvalGateRunDimension[] {
  const overall: EvalGateRunDimension = {
    dimension: OVERALL_METRIC,
    score: row.verdict === "pass" ? 1 : 0,
    scoreState: row.verdict === "inconclusive" ? "inconclusive" : "measured",
    ...(row.verdict === "inconclusive" ? { inconclusiveReason: "inconclusive check verdict" } : {}),
  };
  const ledgerDims: EvalGateRunDimension[] = (row.ledgerDimensions ?? []).map((d) => ({
    dimension: d.dimension,
    score: d.score,
    ...(d.details ? { details: d.details } : {}),
    ...(d.scoreState ? { scoreState: d.scoreState } : {}),
    ...(d.inconclusiveReason ? { inconclusiveReason: d.inconclusiveReason } : {}),
  }));
  return [overall, ...ledgerDims];
}

function toGateCell(
  row: EvalResultRow,
  variantId: "baseline" | "candidate",
  tier: string,
): EvalGateCell {
  const dimensions = resultDimensions(row);
  const tokensUsed = Math.max(0, row.tokensUsed ?? 0);
  const billedTokens = Math.max(0, row.billedTokens ?? tokensUsed);
  const cacheReadTokens = Math.max(0, row.cacheReadTokens ?? 0);
  const durationMs = Math.max(0, row.finishedAt - row.startedAt);
  const status: EvalGateRun["status"] =
    row.verdict === "pass" ? "pass" : row.verdict === "error" ? "error" : "fail";

  const run: EvalGateRun = {
    runIndex: 0,
    dimensions,
    tokensUsed,
    billedTokens,
    cacheReadTokens,
    durationMs,
    status,
  };

  return {
    taskId: row.caseId,
    modelVariantId: tier,
    variantId,
    runs: [run],
    meanScores: dimensions.map((d) => ({
      dimension: d.dimension,
      score: d.score,
      ...(d.details ? { details: d.details } : {}),
      ...(d.scoreState ? { scoreState: d.scoreState } : {}),
      ...(d.inconclusiveReason ? { inconclusiveReason: d.inconclusiveReason } : {}),
    })),
    variance: 0,
    meanTokens: tokensUsed,
    meanBilledTokens: billedTokens,
    meanCacheReadTokens: cacheReadTokens,
    meanDurationMs: durationMs,
    passRate: row.verdict === "pass" ? 1 : 0,
    solveRate: row.verdict === "pass" ? 1 : 0,
  };
}

function computeBtps(
  baselineRows: readonly EvalResultRow[],
  candidateRows: readonly EvalResultRow[],
): EvalGateBtpsSummary {
  const sumBilled = (rows: readonly EvalResultRow[]) =>
    rows.reduce((acc, r) => acc + Math.max(0, r.billedTokens ?? r.tokensUsed ?? 0), 0);
  const countSolved = (rows: readonly EvalResultRow[]) =>
    rows.filter((r) => r.verdict === "pass").length;

  const baselineBilledTokens = sumBilled(baselineRows);
  const candidateBilledTokens = sumBilled(candidateRows);
  const baselineSolved = countSolved(baselineRows);
  const candidateSolved = countSolved(candidateRows);
  const baselineBtps = baselineSolved > 0 ? baselineBilledTokens / baselineSolved : null;
  const candidateBtps = candidateSolved > 0 ? candidateBilledTokens / candidateSolved : null;
  const deltaPct =
    baselineBtps !== null && candidateBtps !== null && baselineBtps > 0
      ? ((candidateBtps - baselineBtps) / baselineBtps) * 100
      : null;

  return {
    baselineBilledTokens,
    candidateBilledTokens,
    baselineSolved,
    candidateSolved,
    baselineBtps,
    candidateBtps,
    deltaPct,
  };
}

/**
 * Evaluate the canonical C4 regression gate on a saved Cortex eval set.
 * Compares two set batches (defaults to the two most recent set runs) through
 * `@reactive-agents/eval`'s `evaluateGate`. Pure over the SQLite read.
 */
export function evaluateEvalSetGate(
  db: CortexDb,
  setId: string,
  options: EvalSetGateOptions = {},
): EvalSetGateOutcome {
  const evalSet = getSet(db, setId);
  if (!evalSet) {
    return { ok: false, status: 404, error: "Case set not found" };
  }

  let baselineBatchId = options.baselineBatchId?.trim() || undefined;
  let candidateBatchId = options.candidateBatchId?.trim() || undefined;
  let note: string | undefined;

  let baselineRows: EvalResultRow[] = [];
  let candidateRows: EvalResultRow[] = [];

  if (baselineBatchId || candidateBatchId) {
    if (!baselineBatchId || !candidateBatchId) {
      return {
        ok: false,
        status: 400,
        error: "Provide both baselineBatchId and candidateBatchId, or omit both to compare the latest two set runs.",
      };
    }
    baselineRows = batchResults(db, baselineBatchId).filter((r) => r.setId === setId);
    candidateRows = batchResults(db, candidateBatchId).filter((r) => r.setId === setId);
    if (baselineRows.length === 0 || candidateRows.length === 0) {
      return {
        ok: false,
        status: 404,
        error: "One or both specified batches have no results for this eval set.",
      };
    }
  } else {
    const trend = setTrend(db, setId, 30);
    if (trend.length >= 2) {
      baselineBatchId = trend[trend.length - 2]!.batchId;
      candidateBatchId = trend[trend.length - 1]!.batchId;
      baselineRows = batchResults(db, baselineBatchId).filter((r) => r.setId === setId);
      candidateRows = batchResults(db, candidateBatchId).filter((r) => r.setId === setId);
    } else if (trend.length === 1) {
      baselineBatchId = trend[0]!.batchId;
      candidateBatchId = trend[0]!.batchId;
      baselineRows = batchResults(db, baselineBatchId).filter((r) => r.setId === setId);
      candidateRows = baselineRows;
      note = "Only one set run exists so far; evaluated parity against itself as baseline.";
    } else {
      const latest = [...latestResultsOfSet(db, setId).values()];
      if (latest.length === 0) {
        return {
          ok: false,
          status: 400,
          error: "Run this eval set at least once before running the regression gate.",
        };
      }
      baselineBatchId = latest[0]!.batchId;
      candidateBatchId = latest[0]!.batchId;
      baselineRows = latest;
      candidateRows = latest;
      note = "No full set batch yet; evaluated parity over each case's latest result.";
    }
  }

  const tier =
    candidateRows.find((r) => r.model)?.model ??
    candidateRows.find((r) => r.provider)?.provider ??
    baselineRows.find((r) => r.model)?.model ??
    "default";

  const policy: LiftPolicy = {
    ...DEFAULT_BYO_GATE_POLICY,
    ...(options.metric?.trim() ? { metric: options.metric.trim() } : {}),
    ...(typeof options.maxRegressionPp === "number" && Number.isFinite(options.maxRegressionPp)
      ? { maxRegressionPp: options.maxRegressionPp }
      : {}),
    ...(typeof options.maxTokenOverheadPct === "number" && Number.isFinite(options.maxTokenOverheadPct)
      ? { maxTokenOverheadPct: options.maxTokenOverheadPct }
      : {}),
    ...(typeof options.minLiftPp === "number" && Number.isFinite(options.minLiftPp)
      ? { minLiftPp: options.minLiftPp }
      : {}),
  };

  const report: EvalGateReport = {
    schemaVersion: 1,
    suiteId: setId,
    generatedAt: new Date().toISOString(),
    taskReports: [
      ...baselineRows.map((r) => toGateCell(r, "baseline", tier)),
      ...candidateRows.map((r) => toGateCell(r, "candidate", tier)),
    ],
  };

  const verdict = evaluateGate(report, "baseline", "candidate", policy);
  const exitCode = decideGateExitCode(verdict);
  const btps = computeBtps(baselineRows, candidateRows);

  return {
    ok: true,
    data: {
      setId: evalSet.id,
      setName: evalSet.name,
      baselineBatchId,
      candidateBatchId,
      verdict,
      exitCode,
      policy,
      btps,
      ...(note ? { note } : {}),
    },
  };
}

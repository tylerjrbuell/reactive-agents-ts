/**
 * A run that exists only as a framework trace file (no Cortex run row: tracing was on but the
 * run was never ingested, or its row was pruned). `GET /api/runs/:runId` answers it with this
 * envelope (`source: "trace"`) instead of a 404, so the run view can open it without a failed
 * request. The summary is read from the trace: facts (`run-trace-facts.ts`) and the framework's
 * own diagnosis (`run-cause.ts`); nothing is re-derived here.
 */
import { Effect } from "effect";
import type { CortexError } from "../errors.js";
import { outcomeClassOf } from "./failure-aggregate.js";
import type { RunCauseReader } from "./run-cause.js";

/** `GET /api/runs/:runId` answer for a run that exists only as a trace file. */
export interface TraceOnlyRun {
  readonly source: "trace";
  readonly runId: string;
  /** Epoch ms of the trace's `run-started`; `0` when the trace has none. */
  readonly startedAt: number;
  readonly status: "completed" | "failed" | "stopped";
  readonly provider: string;
  readonly model: string;
  readonly strategy?: string;
  /** Reasoning iterations, counted from the trace (the stored run's `iterationCount`). */
  readonly iterationCount: number;
  /** Total tokens, read from the trace (the stored run's `tokensUsed`). */
  readonly tokensUsed: number;
  /** The framework's one-line cause (`causeDescription`); absent when the trace cannot be diagnosed. */
  readonly headline?: string;
  /** Set when the run failed: the headline, so the run view shows why. */
  readonly errorMessage?: string;
}

/**
 * Read a run's trace into a {@link TraceOnlyRun}, or `undefined` when the id has no trace file
 * (or the trace is not a run, e.g. a direct model call): the caller then answers 404.
 */
export function readTraceOnlyRun(
  reader: RunCauseReader,
  runId: string,
): Effect.Effect<TraceOnlyRun | undefined, CortexError> {
  const file = reader.traceFileOf(runId);
  if (file === undefined) return Effect.succeed(undefined);
  return reader.analyzeTrace(file).pipe(
    Effect.map((analyzed): TraceOnlyRun | undefined => {
      if (analyzed === undefined || !analyzed.facts.hasRunStarted) return undefined;
      const { facts, report } = analyzed;
      const outcome = report.available ? outcomeClassOf(report.cause) : "unclear";
      const status = outcome === "failed" ? "failed" : outcome === "interrupted" ? "stopped" : "completed";
      return {
        source: "trace",
        runId,
        startedAt: facts.startedAt,
        status,
        provider: facts.provider,
        model: facts.model,
        ...(facts.strategy !== undefined ? { strategy: facts.strategy } : {}),
        iterationCount: facts.iterations,
        tokensUsed: facts.totalTokens,
        ...(report.available ? { headline: report.headline } : {}),
        ...(status === "failed" && report.available ? { errorMessage: report.headline } : {}),
      };
    }),
  );
}

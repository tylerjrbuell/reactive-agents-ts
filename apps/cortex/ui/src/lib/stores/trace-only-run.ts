/**
 * `GET /api/runs/:runId` answers `source: "trace"` for a run that exists only as a framework
 * trace file (no Cortex run row, so no stored events and nothing live). The run view reads
 * what the trace summary carries and stops there: no event replay, no live socket.
 */
import type { RunState, RunVitals } from "./run-store.js";

/** The trace-only envelope (server `TraceOnlyRun`). */
export interface TraceOnlyRunWire {
  readonly source: "trace";
  readonly startedAt?: number;
  readonly status: "completed" | "failed" | "stopped";
  readonly provider?: string;
  readonly model?: string;
  readonly strategy?: string;
  /** Reasoning iterations counted from the trace. */
  readonly iterationCount?: number;
  /** Total tokens read from the trace. */
  readonly tokensUsed?: number;
  readonly headline?: string;
  readonly errorMessage?: string;
}

/** True for the trace-only envelope. */
export function isTraceOnlyRun(run: { readonly source?: unknown }): run is TraceOnlyRunWire {
  return run.source === "trace";
}

/** What the run view says where a trace-only run has no cost record (no events were stored). */
export const TRACE_ONLY_COST_NOTE = "No cost record for a trace-only run";

/**
 * The run state a trace-only envelope sets: its settled status, for a failure the reason, the
 * provider / model / strategy and the iteration and token totals the trace carries (laid over the
 * current vitals), and `traceOnly` so the view shows cost and duration as unknown, not $0.00 / 0.
 */
export function traceOnlyPatch(run: TraceOnlyRunWire, vitals: RunVitals): Pick<RunState, "status" | "errorMessage" | "vitals" | "traceOnly"> {
  return {
    status: run.status,
    errorMessage: run.errorMessage ?? null,
    traceOnly: true,
    vitals: {
      ...vitals,
      ...(run.provider ? { provider: run.provider } : {}),
      ...(run.model ? { model: run.model } : {}),
      ...(run.strategy ? { strategy: run.strategy } : {}),
      ...(run.iterationCount !== undefined ? { loopIteration: run.iterationCount, reasoningSteps: run.iterationCount } : {}),
      ...(run.tokensUsed !== undefined ? { tokensUsed: run.tokensUsed } : {}),
    },
  };
}

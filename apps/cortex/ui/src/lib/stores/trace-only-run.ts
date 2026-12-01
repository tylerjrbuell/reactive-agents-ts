/**
 * `GET /api/runs/:runId` answers `source: "trace"` for a run that exists only as a framework
 * trace file (no Cortex run row, so no stored events and nothing live). The run view reads
 * what the trace summary carries and stops there: no event replay, no live socket.
 */
import type { RunState } from "./run-store.js";

/** The trace-only envelope (server `TraceOnlyRun`). */
export interface TraceOnlyRunWire {
  readonly source: "trace";
  readonly startedAt?: number;
  readonly status: "completed" | "failed" | "stopped";
  readonly provider?: string;
  readonly model?: string;
  readonly strategy?: string;
  readonly headline?: string;
  readonly errorMessage?: string;
}

/** True for the trace-only envelope. */
export function isTraceOnlyRun(run: { readonly source?: unknown }): run is TraceOnlyRunWire {
  return run.source === "trace";
}

/** The run state a trace-only envelope sets: its settled status and, for a failure, the reason. */
export function traceOnlyPatch(run: TraceOnlyRunWire): Pick<RunState, "status" | "errorMessage"> {
  return { status: run.status, errorMessage: run.errorMessage ?? null };
}

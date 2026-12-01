/**
 * "Why it ended" for a finished run: the framework's own trace diagnosis
 * (`analyzeCause` + `attributeFailure` from `@reactive-agents/trace`, the engine
 * behind `rax-diagnose cause`) over the run's recorded JSONL trace. The headline
 * and the next steps are the framework's own words (`causeDescription`,
 * `causeNextActions`, the same lines `rax-diagnose cause` prints); Cortex adds
 * only the kernel loop each evidence event belongs to so the run view can link it
 * to its trace row. Computed lazily and cached per run until the trace file changes.
 */
import { existsSync, statSync } from "node:fs";
import { Effect } from "effect";
import {
  analyzeCause,
  attributeFailure,
  causeDescription,
  causeNextActions,
  loadTrace,
  type AttributionVerdict,
  type CauseConfidence,
  type CauseEvidence,
  type FailureCause,
  type Trace,
} from "@reactive-agents/trace";
import { CortexError } from "../errors.js";
import { findRunTraceFile, traceDirs } from "./run-trace-file.js";
import { traceFacts, type RunTraceFacts } from "./run-trace-facts.js";

/** One trace event that supports a verdict, with the kernel loop it belongs to. */
export interface RunCauseEvidence {
  readonly eventKind: string;
  readonly seq: number;
  readonly detail: string;
  /** 1-based kernel loop (the run view's trace row), or `null` for run-level events. */
  readonly loop: number | null;
}

/** `GET /api/runs/:runId/cause` response. */
export type RunCauseReport =
  | { readonly available: false; readonly reason: "no-trace" | "not-a-run" }
  | {
      readonly available: true;
      readonly runId: string;
      readonly cause: FailureCause;
      readonly subCause?: string;
      /** Framework `causeDescription(cause)`. */
      readonly headline: string;
      /** Framework `causeNextActions({ cause, subCause })`: what to try, most useful first; empty when nothing points to an action. */
      readonly nextActions: readonly string[];
      readonly confidence: CauseConfidence;
      readonly outcomeStatus: string;
      readonly authority?: string;
      readonly evidence: readonly RunCauseEvidence[];
      /** Trace signals that would have made the verdict decisive. */
      readonly missing: readonly string[];
      readonly attribution: {
        readonly verdict: AttributionVerdict;
        readonly reason: string;
        readonly confidence: CauseConfidence;
        /** 1-based loop whose output produced the failing artifact or answer. */
        readonly divergenceLoop?: number;
        readonly target?: { readonly kind: "file" | "answer"; readonly ref: string };
        readonly evidence: readonly RunCauseEvidence[];
        readonly missing: readonly string[];
        readonly alsoMatched: readonly string[];
      };
    };

/** Trace `iter` is 0-based (-1 before the first loop); the run view numbers loops from 1. */
const loopOfIter = (iter: number | undefined): number | null =>
  typeof iter === "number" && iter >= 0 ? iter + 1 : null;

/**
 * Diagnose a loaded trace. Pure: the same trace always gives the same report.
 * A trace with no run lifecycle (a direct model call) reports `not-a-run`.
 */
export function diagnoseTrace(trace: Trace): RunCauseReport {
  const iterBySeq = new Map<number, number>();
  for (const e of trace.events) iterBySeq.set(e.seq, e.iter);
  const withLoop = (list: readonly CauseEvidence[]): RunCauseEvidence[] =>
    list.map((e) => ({ eventKind: e.eventKind, seq: e.seq, detail: e.detail, loop: loopOfIter(iterBySeq.get(e.seq)) }));
  const c = analyzeCause(trace);
  if (c.cause === "direct-chat") return { available: false, reason: "not-a-run" };
  const a = attributeFailure(trace);
  const divergenceLoop = a.divergenceTurn ? loopOfIter(a.divergenceTurn.iter) : null;
  return {
    available: true,
    runId: c.runId,
    cause: c.cause,
    ...(c.subCause ? { subCause: c.subCause } : {}),
    headline: causeDescription(c.cause, c.subCause),
    nextActions: causeNextActions(c),
    confidence: c.confidence,
    outcomeStatus: c.outcomeStatus,
    ...(c.authority ? { authority: c.authority } : {}),
    evidence: withLoop(c.evidence),
    missing: c.missing,
    attribution: {
      verdict: a.verdict,
      reason: a.reason,
      confidence: a.confidence,
      ...(divergenceLoop !== null ? { divergenceLoop } : {}),
      ...(a.target ? { target: { kind: a.target.kind, ref: a.target.ref } } : {}),
      evidence: withLoop(a.evidence),
      missing: a.missing,
      alsoMatched: a.alsoMatched,
    },
  };
}

/** Reads and caches run diagnoses. One per server (see `runsRouter`). */
export interface RunCauseReader {
  /** The run's diagnosis, recomputed only when its trace file changed since the last read. */
  readonly causeOf: (runId: string) => Effect.Effect<RunCauseReport, CortexError>;
  /**
   * The diagnosis of one trace file, keyed by its path (a chat turn's trace has no desk run
   * row). Same analyzer and the same size+mtime cache as {@link causeOf}; a missing file
   * is `{ available: false, reason: "no-trace" }`.
   */
  /** Path of the run's trace file in this reader's directories, or `undefined` (malformed id, or no file). */
  readonly traceFileOf: (runId: string) => string | undefined;
  readonly causeOfTrace: (file: string) => Effect.Effect<RunCauseReport, CortexError>;
  /**
   * The diagnosis and the run facts (model, strategy, start time, per-tool outcomes) of one
   * trace file from ONE load, cached together by size+mtime. The failure dashboard reads
   * every run through this, so it never parses a trace twice or runs a second analyzer.
   * A missing file is `undefined`.
   */
  readonly analyzeTrace: (file: string) => Effect.Effect<AnalyzedTrace | undefined, CortexError>;
}

/** One trace's diagnosis and facts (see {@link RunCauseReader.analyzeTrace}). */
export interface AnalyzedTrace {
  readonly report: RunCauseReport;
  readonly facts: RunTraceFacts;
}

interface CacheEntry {
  readonly stamp: string;
  readonly analyzed: AnalyzedTrace;
}

/**
 * Build a {@link RunCauseReader} over `dirs` (default: the tracer's directories).
 * The cache key is the trace file's size and mtime, so a run still writing its
 * trace is re-diagnosed on the next read; at most `maxEntries` runs are kept (600:
 * one failure-dashboard window).
 */
export function makeRunCauseReader(opts: { readonly dirs?: () => readonly string[]; readonly maxEntries?: number } = {}): RunCauseReader {
  const dirs = opts.dirs ?? traceDirs;
  const maxEntries = opts.maxEntries ?? 600;
  const cache = new Map<string, CacheEntry>();
  const remember = (key: string, entry: CacheEntry): void => {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };
  /** The one diagnosis path: stat, cache by size+mtime, load, analyze. `label` only words errors. */
  const analyzeFile = (file: string, label: string): Effect.Effect<AnalyzedTrace | undefined, CortexError> =>
    Effect.gen(function* () {
      if (!existsSync(file)) return undefined;
      const st = yield* Effect.try({
        try: () => statSync(file),
        catch: (cause) => new CortexError({ message: `Could not read the trace for ${label}`, cause }),
      });
      const stamp = `${st.size}:${st.mtimeMs}`;
      const hit = cache.get(file);
      if (hit && hit.stamp === stamp) return hit.analyzed;
      const trace = yield* Effect.tryPromise({
        try: () => loadTrace(file),
        catch: (cause) => new CortexError({ message: `Could not read the trace for ${label}`, cause }),
      });
      const analyzed = yield* Effect.try({
        try: (): AnalyzedTrace => ({ report: diagnoseTrace(trace), facts: traceFacts(trace) }),
        catch: (cause) => new CortexError({ message: `Could not diagnose run ${label}`, cause }),
      });
      remember(file, { stamp, analyzed });
      return analyzed;
    });
  const diagnoseFile = (file: string, label: string): Effect.Effect<RunCauseReport, CortexError> =>
    analyzeFile(file, label).pipe(Effect.map((a) => a?.report ?? ({ available: false, reason: "no-trace" } as const)));
  return {
    causeOf: (runId) => {
      const file = findRunTraceFile(runId, dirs());
      return file === undefined ? Effect.succeed({ available: false, reason: "no-trace" } as const) : diagnoseFile(file, runId);
    },
    traceFileOf: (runId) => findRunTraceFile(runId, dirs()),
    causeOfTrace: (file) => diagnoseFile(file, file),
    analyzeTrace: (file) => analyzeFile(file, file),
  };
}

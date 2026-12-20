/**
 * Builds the failure dashboard's per-run facts from the recorded traces, without a second
 * analyzer: each run is read through `RunCauseReader.analyzeTrace` (the framework's cause
 * and attribution plus the run facts, one load, cached by trace file size+mtime, the same
 * engine behind `rax diagnose attribute --all`), so re-opening the dashboard re-reads only
 * files that changed.
 *
 * Bounded: the newest `limit` files in the window are visited newest first, and the read
 * stops at `budgetMs` and says so (`partial`), so a trace directory of thousands of runs
 * never blocks a request. Chat turns and desk runs are both here (both write tracer files).
 * Only top-level runs count: a sub-agent's run belongs to its parent, and Cortex's own
 * utility calls (titles, summaries) are not the user's runs.
 */
import { readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { Effect } from "effect";
import type { CortexError } from "../errors.js";
import type { RunFact } from "./failure-aggregate.js";
import type { RunCauseReader } from "./run-cause.js";
import { traceDirs } from "./run-trace-file.js";

/** What a read is allowed to do. */
export interface ReadOptions {
  /** Only runs started within this many ms of now; absent = every run on disk. */
  readonly windowMs?: number | undefined;
  /** Most trace files to analyse (newest first). */
  readonly limit: number;
  /** Stop starting new analyses after this many ms. */
  readonly budgetMs: number;
}

/** How much of the window the facts cover ("based on N runs, M analysed"). */
export interface FactsSample {
  /** Trace files in the window. */
  readonly considered: number;
  /** Runs that became facts. */
  readonly analysed: number;
  /** Files visited that are not counted: sub-agent runs, utility calls, direct model calls, unreadable or out-of-window traces. */
  readonly skipped: number;
  /** The time budget ended the read before every file in `limit` was visited. */
  readonly partial: boolean;
  /** More files were in the window than `limit` allowed. */
  readonly capped: boolean;
  readonly limit: number;
}

/** Result of {@link RunFactsReader.read}. */
export interface FactsRead {
  readonly facts: readonly RunFact[];
  readonly sample: FactsSample;
}

/** Reads {@link RunFact}s from the trace directories. One per server. */
export interface RunFactsReader {
  readonly read: (opts: ReadOptions) => Effect.Effect<FactsRead, CortexError>;
}

/** Cortex's own housekeeping runs (chat titles, summaries); never the user's. */
const UTILITY_ORIGINS: ReadonlySet<string> = new Set(["cortex-utility"]);

interface Candidate {
  readonly file: string;
  readonly mtimeMs: number;
}

/** Trace files in `dirs`, one per run id (the first directory wins), newest first. */
function listTraceFiles(dirs: readonly string[], sinceMs: number | undefined): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl") || seen.has(name)) continue;
      const file = join(dir, name);
      try {
        const mtimeMs = statSync(file).mtimeMs;
        seen.add(name);
        if (sinceMs === undefined || mtimeMs >= sinceMs) out.push({ file, mtimeMs });
      } catch {
        /* vanished between readdir and stat */
      }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
}

/**
 * Build a {@link RunFactsReader}. `dirs` defaults to the tracer's directories; `now` and
 * `clock` are injectable so window and budget behaviour is testable without sleeping.
 */
export function makeRunFactsReader(opts: {
  readonly analyzer: Pick<RunCauseReader, "analyzeTrace">;
  readonly dirs?: () => readonly string[];
  readonly now?: () => number;
  readonly clock?: () => number;
}): RunFactsReader {
  const dirs = opts.dirs ?? traceDirs;
  const now = opts.now ?? Date.now;
  const clock = opts.clock ?? Date.now;
  return {
    read: (o) =>
      Effect.gen(function* () {
        const cutoff = o.windowMs === undefined ? undefined : now() - o.windowMs;
        const files = listTraceFiles(dirs(), cutoff);
        const limit = Math.max(0, Math.floor(o.limit));
        const visit = files.slice(0, limit);
        const started = clock();
        const facts: RunFact[] = [];
        let skipped = 0;
        let partial = false;
        for (const c of visit) {
          if (clock() - started >= o.budgetMs) {
            partial = true;
            break;
          }
          const analyzed = yield* opts.analyzer.analyzeTrace(c.file).pipe(Effect.catchAll(() => Effect.succeed(undefined)));
          const t = analyzed?.facts;
          if (
            analyzed === undefined ||
            !analyzed.report.available ||
            t === undefined ||
            !t.hasRunStarted ||
            t.depth > 0 ||
            (t.origin !== undefined && UTILITY_ORIGINS.has(t.origin)) ||
            (cutoff !== undefined && t.startedAt > 0 && t.startedAt < cutoff)
          ) {
            skipped += 1;
            continue;
          }
          const r = analyzed.report;
          facts.push({
            runId: r.runId || basename(c.file, ".jsonl"),
            model: t.model,
            provider: t.provider,
            ...(t.strategy !== undefined ? { strategy: t.strategy } : {}),
            startedAt: t.startedAt,
            cause: r.cause,
            headline: r.headline,
            verdict: r.attribution.verdict,
            toolStats: t.tools,
          });
        }
        return {
          facts,
          sample: { considered: files.length, analysed: facts.length, skipped, partial, capped: files.length > limit, limit },
        };
      }),
  };
}

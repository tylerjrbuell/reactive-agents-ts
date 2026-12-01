/**
 * `GET /api/runs/failures`: the cross-run failure dashboard's data. The framework's
 * per-run diagnosis (cause and attribution) over the recent trace files, folded by
 * `services/failure-aggregate.ts`; the Cortex twin of `rax-diagnose attribute --all`.
 * Chat turns and desk runs are both covered (both write tracer files).
 *
 * Query: `window` (`7d` default, `30d`, `all`), `limit` (trace files to analyse,
 * default 300, at most 500) and the drill-down filters `model`, `provider`,
 * `strategy`, `tool`, `cause`, `verdict` (see `FILTER_KEYS`). The report and the run
 * list are both over the filtered runs; `sample` says how much of the window was read.
 */
import { Effect } from "effect";
import { Elysia } from "elysia";
import {
  aggregateFailures,
  FILTER_KEYS,
  filterFacts,
  problemRuns,
  type FactFilter,
  type FailureReport,
  type ProblemRun,
} from "../services/failure-aggregate.js";
import type { FactsSample, RunFactsReader } from "../services/run-facts-reader.js";

/** Windows the endpoint accepts. */
export const FAILURE_WINDOWS = { "7d": 7 * 86_400_000, "30d": 30 * 86_400_000, all: undefined } as const;

/** A window id. */
export type FailureWindow = keyof typeof FAILURE_WINDOWS;

/** Default and largest number of trace files one request analyses. */
export const DEFAULT_FAILURE_LIMIT = 300;
export const MAX_FAILURE_LIMIT = 500;
/** Longest one request spends starting new analyses (cached runs cost almost nothing). */
export const FAILURE_BUDGET_MS = 8_000;
/** Runs listed under the numbers. */
export const FAILURE_RUN_LIST_LIMIT = 100;

/** `GET /api/runs/failures` response. */
export interface FailureView {
  readonly window: FailureWindow;
  readonly filter: FactFilter;
  readonly sample: FactsSample;
  readonly report: FailureReport;
  /** The runs behind the numbers (failed, flagged, or with a failed tool call), newest first. */
  readonly runs: readonly ProblemRun[];
  /** Runs matching the filter, of which `runs` lists at most {@link FAILURE_RUN_LIST_LIMIT}. */
  readonly matched: number;
  readonly generatedAt: number;
}

const isWindow = (v: string): v is FailureWindow => Object.hasOwn(FAILURE_WINDOWS, v);

/** Clamp a `limit` query to 1..{@link MAX_FAILURE_LIMIT}; non-numeric falls back to the default. */
export function failureLimitOf(raw: unknown): number {
  const n = typeof raw === "string" || typeof raw === "number" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n)) return DEFAULT_FAILURE_LIMIT;
  return Math.min(MAX_FAILURE_LIMIT, Math.max(1, Math.floor(n)));
}

/** The drill-down filter a query asks for: only the registered keys, only non-empty strings. */
export function failureFilterOf(query: Readonly<Record<string, unknown>>): FactFilter {
  const out: Partial<Record<(typeof FILTER_KEYS)[number], string>> = {};
  for (const k of FILTER_KEYS) {
    const v = query[k];
    if (typeof v === "string" && v.trim() !== "") out[k] = v;
  }
  return out;
}

/** Build the response over a facts reader. */
export function buildFailureView(
  reader: RunFactsReader,
  p: { readonly window: FailureWindow; readonly limit: number; readonly filter: FactFilter; readonly now?: () => number },
) {
  const windowMs = FAILURE_WINDOWS[p.window];
  return reader.read({ ...(windowMs !== undefined ? { windowMs } : {}), limit: p.limit, budgetMs: FAILURE_BUDGET_MS }).pipe(
    Effect.map((read): FailureView => {
      const facts = filterFacts(read.facts, p.filter);
      return {
        window: p.window,
        filter: p.filter,
        sample: read.sample,
        report: aggregateFailures(facts),
        runs: problemRuns(facts, FAILURE_RUN_LIST_LIMIT),
        matched: facts.length,
        generatedAt: (p.now ?? Date.now)(),
      };
    }),
  );
}

/** The failures router. Mounted beside `runsRouter`; the static `/failures` path wins over `/:runId`. */
export const runFailuresRouter = (reader: RunFactsReader) =>
  new Elysia({ prefix: "/api/runs" }).get("/failures", async ({ query, set }) => {
    const windowRaw = typeof query["window"] === "string" ? query["window"] : "7d";
    if (!isWindow(windowRaw)) {
      set.status = 400;
      return { error: "window must be 7d, 30d or all" };
    }
    try {
      return await Effect.runPromise(
        buildFailureView(reader, { window: windowRaw, limit: failureLimitOf(query["limit"]), filter: failureFilterOf(query) }),
      );
    } catch (e) {
      set.status = 500;
      return { error: String(e) };
    }
  });

/**
 * Cross-run failure report: the diagnosis of many runs folded into counts, rates,
 * a day-by-day trend, a per-tool failure table and breakdowns by model, provider and
 * strategy. Pure: it reads per-run facts (the framework's own cause and attribution
 * per run, built by `run-facts-reader.ts`) and never analyses a trace or decides a
 * cause itself. The CLI twin is `rax-diagnose attribute --all`.
 *
 * A breakdown dimension is one entry in {@link DIMENSIONS} (the dashboard draws
 * whatever the report lists), and a drill-down filter is one entry in
 * {@link FILTERS}: a new dimension (agent, prompt, workspace) is one entry in each.
 */

/** Framework `AttributionVerdict` plus the wire's open string, so a newer framework value never breaks the report. */
export type FactVerdict = string;

/** One tool's calls and failures inside one run (see `run-trace-facts.ts`). */
export interface FactToolStat {
  readonly tool: string;
  readonly calls: number;
  readonly failures: number;
  readonly sampleError?: string;
}

/** What the dashboard knows about one analysed run. */
export interface RunFact {
  readonly runId: string;
  readonly model: string;
  readonly provider: string;
  /** Absent on traces recorded before the strategy was stamped; buckets as `unknown`. */
  readonly strategy?: string | undefined;
  /** Epoch ms; `0` when unknown (kept in the counts, left out of the trend). */
  readonly startedAt: number;
  /** Framework `FailureCause` (kept a string so a newer framework cause degrades to `failed`). */
  readonly cause: string;
  /** Framework `causeDescription`. */
  readonly headline: string;
  /** Framework attribution verdict: `harness`, `model`, `environment`, `unattributed`, `not-failed`. */
  readonly verdict: FactVerdict;
  readonly toolStats: readonly FactToolStat[];
}

/** How a run ended, for counting. */
export type OutcomeClass = "ok" | "flagged" | "failed" | "interrupted" | "unclear";

const FLAGGED_CAUSES: ReadonlySet<string> = new Set(["ungrounded-success", "success-with-warning"]);
const INTERRUPTED_CAUSES: ReadonlySet<string> = new Set(["user-stop", "paused"]);
const UNCLEAR_CAUSES: ReadonlySet<string> = new Set(["incomplete-trace", "undetermined"]);

/**
 * `ok` (cause `none`), `flagged` (a success the framework doubts), `interrupted` (the
 * person stopped or paused it: not a fault), `unclear` (trace too thin to say) or
 * `failed`. A cause this server does not know counts as `failed`, never silently ok.
 */
export function outcomeClassOf(cause: string): OutcomeClass {
  if (cause === "none") return "ok";
  if (FLAGGED_CAUSES.has(cause)) return "flagged";
  if (INTERRUPTED_CAUSES.has(cause)) return "interrupted";
  if (UNCLEAR_CAUSES.has(cause)) return "unclear";
  return "failed";
}

const isProblem = (f: RunFact): boolean => {
  const c = outcomeClassOf(f.cause);
  return c === "failed" || c === "flagged";
};

/** Who is at fault, over problem runs. */
export interface VerdictSplit {
  readonly harness: number;
  readonly model: number;
  readonly environment: number;
  readonly unattributed: number;
}

const emptySplit = (): { harness: number; model: number; environment: number; unattributed: number } => ({
  harness: 0,
  model: 0,
  environment: 0,
  unattributed: 0,
});

const addVerdict = (s: { harness: number; model: number; environment: number; unattributed: number }, verdict: string): void => {
  if (verdict === "harness" || verdict === "model" || verdict === "environment") s[verdict] += 1;
  else s.unattributed += 1;
};

/** Totals over every analysed run. */
export interface FailureTotals {
  readonly runs: number;
  readonly ok: number;
  readonly failed: number;
  readonly flagged: number;
  readonly interrupted: number;
  readonly unclear: number;
  /** `failed + flagged`. */
  readonly problems: number;
  /** `problems / runs`; 0 with no runs. */
  readonly rate: number;
}

/** One cause with how often it ended a run. */
export interface CauseBucket {
  readonly cause: string;
  readonly headline: string;
  readonly count: number;
  /** Share of problem runs. */
  readonly share: number;
  readonly verdicts: VerdictSplit;
}

/** One value of a breakdown dimension (one model, one provider, one strategy). */
export interface DimensionBucket {
  readonly key: string;
  readonly runs: number;
  readonly problems: number;
  readonly failed: number;
  readonly flagged: number;
  /** `problems / runs`. */
  readonly rate: number;
  readonly verdicts: VerdictSplit;
  readonly topCause?: { readonly cause: string; readonly headline: string; readonly count: number };
}

/** A breakdown dimension and its buckets, worst first. */
export interface DimensionReport {
  readonly id: DimensionId;
  readonly label: string;
  readonly buckets: readonly DimensionBucket[];
  /** Buckets cut off after {@link DIMENSION_LIMIT}. */
  readonly more: number;
}

/** One tool across the window. */
export interface ToolFailureRow {
  readonly tool: string;
  readonly calls: number;
  readonly failures: number;
  /** `failures / calls`. */
  readonly failureRate: number;
  readonly runsAffected: number;
  readonly topError?: string;
}

/** One UTC day of the trend. */
export interface TrendPoint {
  /** `YYYY-MM-DD`, UTC. */
  readonly day: string;
  readonly runs: number;
  readonly problems: number;
  readonly harness: number;
  readonly model: number;
  readonly environment: number;
}

/** The cross-run failure report. */
export interface FailureReport {
  readonly totals: FailureTotals;
  readonly verdicts: VerdictSplit;
  readonly causes: readonly CauseBucket[];
  readonly dimensions: readonly DimensionReport[];
  readonly tools: readonly ToolFailureRow[];
  readonly trend: readonly TrendPoint[];
}

/** One breakdown dimension: what the dashboard slices runs by. */
export interface Dimension {
  readonly id: string;
  readonly label: string;
  readonly keyOf: (f: RunFact) => string;
}

const UNKNOWN = "unknown";

/** The breakdown registry. A new dimension is one entry here and one in {@link FILTERS}. */
export const DIMENSIONS = [
  { id: "model", label: "Model", keyOf: (f: RunFact) => f.model || UNKNOWN },
  { id: "provider", label: "Provider", keyOf: (f: RunFact) => f.provider || UNKNOWN },
  { id: "strategy", label: "Strategy", keyOf: (f: RunFact) => f.strategy || UNKNOWN },
] as const satisfies readonly Dimension[];

/** Id of a registered breakdown dimension. */
export type DimensionId = (typeof DIMENSIONS)[number]["id"];

/** Most buckets one dimension lists; the rest are counted in `more`. */
export const DIMENSION_LIMIT = 20;

/** Most days the trend lists (the newest). */
export const TREND_MAX_DAYS = 90;

/** Drill-down filters: the dimensions plus tool, cause and verdict. One matcher each. */
export const FILTERS = {
  model: (f: RunFact, v: string) => (f.model || UNKNOWN) === v,
  provider: (f: RunFact, v: string) => (f.provider || UNKNOWN) === v,
  strategy: (f: RunFact, v: string) => (f.strategy || UNKNOWN) === v,
  tool: (f: RunFact, v: string) => f.toolStats.some((t) => t.tool === v && t.failures > 0),
  cause: (f: RunFact, v: string) => f.cause === v,
  verdict: (f: RunFact, v: string) => f.verdict === v,
} as const satisfies Record<string, (f: RunFact, v: string) => boolean>;

/** Key of a drill-down filter. */
export type FilterKey = keyof typeof FILTERS;

/** The filter keys, in the order the UI and URL list them. */
export const FILTER_KEYS = Object.keys(FILTERS) as readonly FilterKey[];

/** A drill-down: every present key must match. */
export type FactFilter = Partial<Record<FilterKey, string>>;

/** The facts that match every key of `filter`. */
export function filterFacts(facts: readonly RunFact[], filter: FactFilter): RunFact[] {
  const active = FILTER_KEYS.flatMap((k) => {
    const v = filter[k];
    return v === undefined || v === "" ? [] : [[k, v] as const];
  });
  return facts.filter((f) => active.every(([k, v]) => FILTERS[k](f, v)));
}

const byCountThenName = (a: readonly [string, number], b: readonly [string, number]): number =>
  b[1] - a[1] || a[0].localeCompare(b[0]);

/** Newest first, ties by run id: the order every fold sees, so input order never changes a report. */
const canonical = (facts: readonly RunFact[]): RunFact[] =>
  [...facts].sort((a, b) => b.startedAt - a.startedAt || a.runId.localeCompare(b.runId));

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function trendOf(facts: readonly RunFact[]): TrendPoint[] {
  const byDay = new Map<string, { runs: number; problems: number; harness: number; model: number; environment: number }>();
  for (const f of facts) {
    if (f.startedAt <= 0) continue;
    const day = dayOf(f.startedAt);
    const p = byDay.get(day) ?? { runs: 0, problems: 0, harness: 0, model: 0, environment: 0 };
    p.runs += 1;
    if (isProblem(f)) {
      p.problems += 1;
      if (f.verdict === "harness" || f.verdict === "model" || f.verdict === "environment") p[f.verdict] += 1;
    }
    byDay.set(day, p);
  }
  const days = [...byDay.keys()].sort();
  const first = days[0];
  const last = days[days.length - 1];
  if (first === undefined || last === undefined) return [];
  const out: TrendPoint[] = [];
  const end = Date.parse(`${last}T00:00:00Z`);
  for (let t = Date.parse(`${first}T00:00:00Z`); t <= end; t += 86_400_000) {
    const day = dayOf(t);
    out.push({ day, ...(byDay.get(day) ?? { runs: 0, problems: 0, harness: 0, model: 0, environment: 0 }) });
  }
  return out.slice(-TREND_MAX_DAYS);
}

function bucketsOf(facts: readonly RunFact[], keyOf: (f: RunFact) => string): { buckets: DimensionBucket[]; more: number } {
  const groups = new Map<string, RunFact[]>();
  for (const f of facts) {
    const k = keyOf(f);
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  const all: DimensionBucket[] = [...groups.entries()].map(([key, rows]) => {
    const problems = rows.filter(isProblem);
    const verdicts = emptySplit();
    const causes = new Map<string, number>();
    const headlines = new Map<string, string>();
    for (const p of problems) {
      addVerdict(verdicts, p.verdict);
      causes.set(p.cause, (causes.get(p.cause) ?? 0) + 1);
      if (!headlines.has(p.cause)) headlines.set(p.cause, p.headline);
    }
    const top = [...causes.entries()].sort(byCountThenName)[0];
    return {
      key,
      runs: rows.length,
      problems: problems.length,
      failed: problems.filter((p) => outcomeClassOf(p.cause) === "failed").length,
      flagged: problems.filter((p) => outcomeClassOf(p.cause) === "flagged").length,
      rate: rows.length === 0 ? 0 : problems.length / rows.length,
      verdicts,
      ...(top ? { topCause: { cause: top[0], headline: headlines.get(top[0]) ?? top[0], count: top[1] } } : {}),
    };
  });
  all.sort((a, b) => b.problems - a.problems || b.rate - a.rate || b.runs - a.runs || a.key.localeCompare(b.key));
  return { buckets: all.slice(0, DIMENSION_LIMIT), more: Math.max(0, all.length - DIMENSION_LIMIT) };
}

function toolRowsOf(facts: readonly RunFact[]): ToolFailureRow[] {
  // Calls count every run's calls to a tool, so the rate is the tool's over the whole window, not the failing runs'.
  const acc = new Map<string, { calls: number; failures: number; runs: number; errors: Map<string, number> }>();
  for (const f of facts) {
    for (const t of f.toolStats) {
      const a = acc.get(t.tool) ?? { calls: 0, failures: 0, runs: 0, errors: new Map<string, number>() };
      a.calls += t.calls;
      if (t.failures > 0) {
        a.failures += t.failures;
        a.runs += 1;
        if (t.sampleError) a.errors.set(t.sampleError, (a.errors.get(t.sampleError) ?? 0) + t.failures);
      }
      acc.set(t.tool, a);
    }
  }
  return [...acc.entries()]
    .filter(([, a]) => a.failures > 0)
    .map(([tool, a]) => {
      const top = [...a.errors.entries()].sort(byCountThenName)[0]?.[0];
      return {
        tool,
        calls: a.calls,
        failures: a.failures,
        failureRate: a.calls === 0 ? 0 : a.failures / a.calls,
        runsAffected: a.runs,
        ...(top !== undefined ? { topError: top } : {}),
      };
    })
    .sort((a, b) => b.failures - a.failures || b.failureRate - a.failureRate || a.tool.localeCompare(b.tool));
}

/**
 * Fold per-run facts into a {@link FailureReport}. Pure and order-independent; the
 * window is the caller's choice of facts, so the fold never reads the clock.
 */
export function aggregateFailures(facts: readonly RunFact[]): FailureReport {
  const rows = canonical(facts);
  const problems = rows.filter(isProblem);
  const count = (c: OutcomeClass): number => rows.filter((f) => outcomeClassOf(f.cause) === c).length;
  const verdicts = emptySplit();
  const causeAcc = new Map<string, { count: number; headline: string; verdicts: ReturnType<typeof emptySplit> }>();
  for (const p of problems) {
    addVerdict(verdicts, p.verdict);
    const c = causeAcc.get(p.cause) ?? { count: 0, headline: p.headline, verdicts: emptySplit() };
    c.count += 1;
    addVerdict(c.verdicts, p.verdict);
    causeAcc.set(p.cause, c);
  }
  const causes: CauseBucket[] = [...causeAcc.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .map(([cause, c]) => ({ cause, headline: c.headline, count: c.count, share: c.count / problems.length, verdicts: c.verdicts }));
  return {
    totals: {
      runs: rows.length,
      ok: count("ok"),
      failed: count("failed"),
      flagged: count("flagged"),
      interrupted: count("interrupted"),
      unclear: count("unclear"),
      problems: problems.length,
      rate: rows.length === 0 ? 0 : problems.length / rows.length,
    },
    verdicts,
    causes,
    dimensions: DIMENSIONS.map((d) => ({ id: d.id, label: d.label, ...bucketsOf(rows, d.keyOf) })),
    tools: toolRowsOf(rows),
    trend: trendOf(rows),
  };
}

/** One run in the drill-down list. */
export interface ProblemRun {
  readonly runId: string;
  readonly startedAt: number;
  readonly model: string;
  readonly provider: string;
  readonly strategy: string;
  readonly cause: string;
  readonly headline: string;
  readonly verdict: string;
  readonly outcome: OutcomeClass;
  /** Failed tool calls in the run. */
  readonly toolFailures: number;
}

/**
 * The runs behind the numbers: failed and flagged runs, plus any run with a failed tool
 * call (a run can succeed around a tool that kept failing). Newest first, at most `limit`.
 */
export function problemRuns(facts: readonly RunFact[], limit: number): ProblemRun[] {
  return canonical(facts)
    .map((f) => ({
      runId: f.runId,
      startedAt: f.startedAt,
      model: f.model || UNKNOWN,
      provider: f.provider || UNKNOWN,
      strategy: f.strategy || UNKNOWN,
      cause: f.cause,
      headline: f.headline,
      verdict: f.verdict,
      outcome: outcomeClassOf(f.cause),
      toolFailures: f.toolStats.reduce((n, t) => n + t.failures, 0),
    }))
    .filter((r) => r.outcome === "failed" || r.outcome === "flagged" || r.toolFailures > 0)
    .slice(0, Math.max(0, limit));
}

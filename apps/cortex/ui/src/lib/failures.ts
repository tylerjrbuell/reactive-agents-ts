/**
 * Failure dashboard rules (`/runs/failures`): the client for `GET /api/runs/failures`
 * (server `api/run-failures.ts`, `services/failure-aggregate.ts`), the URL state, the
 * wording and the chart geometry. Pure; the components draw what this returns. Cortex
 * only words the framework's own diagnosis here; it never re-derives a cause.
 */
import { CORTEX_SERVER_URL } from "$lib/constants.js";

/** Windows the server accepts. */
export const FAILURE_WINDOWS = ["7d", "30d", "all"] as const;
/** A window id. */
export type FailureWindow = (typeof FAILURE_WINDOWS)[number];
/** The window the page opens with. */
export const DEFAULT_WINDOW: FailureWindow = "7d";

/** Drill-down keys, in the order the URL and the chips list them (server `FILTER_KEYS`). */
export const FILTER_KEYS = ["model", "provider", "strategy", "tool", "cause", "verdict"] as const;
/** A drill-down key. */
export type FilterKey = (typeof FILTER_KEYS)[number];
/** Active drill-down. */
export type FailureFilter = Partial<Record<FilterKey, string>>;

/** The page's state, all of it in the URL. */
export interface FailureQuery {
  readonly window: FailureWindow;
  readonly filter: FailureFilter;
}

/** How a run ended, for counting (server `OutcomeClass`). */
export type OutcomeClass = "ok" | "flagged" | "failed" | "interrupted" | "unclear";

/** Who is at fault, counted over problem runs (server `VerdictSplit`). */
export interface VerdictSplit {
  readonly harness: number;
  readonly model: number;
  readonly environment: number;
  readonly unattributed: number;
}

/** Wire shape of `GET /api/runs/failures` (server `FailureView`). */
export interface FailureView {
  readonly window: FailureWindow;
  readonly filter: FailureFilter;
  readonly sample: {
    readonly considered: number;
    readonly analysed: number;
    readonly skipped: number;
    readonly partial: boolean;
    readonly capped: boolean;
    readonly limit: number;
  };
  readonly report: {
    readonly totals: {
      readonly runs: number;
      readonly ok: number;
      readonly failed: number;
      readonly flagged: number;
      readonly interrupted: number;
      readonly unclear: number;
      readonly problems: number;
      readonly rate: number;
    };
    readonly verdicts: VerdictSplit;
    readonly causes: readonly {
      readonly cause: string;
      readonly headline: string;
      readonly count: number;
      readonly share: number;
      readonly verdicts: VerdictSplit;
    }[];
    readonly dimensions: readonly {
      readonly id: string;
      readonly label: string;
      readonly more: number;
      readonly buckets: readonly {
        readonly key: string;
        readonly runs: number;
        readonly problems: number;
        readonly failed: number;
        readonly flagged: number;
        readonly rate: number;
        readonly verdicts: VerdictSplit;
        readonly topCause?: { readonly cause: string; readonly headline: string; readonly count: number };
      }[];
    }[];
    readonly tools: readonly {
      readonly tool: string;
      readonly calls: number;
      readonly failures: number;
      readonly failureRate: number;
      readonly runsAffected: number;
      readonly topError?: string;
    }[];
    readonly trend: readonly {
      readonly day: string;
      readonly runs: number;
      readonly problems: number;
      readonly harness: number;
      readonly model: number;
      readonly environment: number;
    }[];
  };
  readonly runs: readonly {
    readonly runId: string;
    readonly startedAt: number;
    readonly model: string;
    readonly provider: string;
    readonly strategy: string;
    readonly cause: string;
    readonly headline: string;
    readonly verdict: string;
    readonly outcome: OutcomeClass;
    readonly toolFailures: number;
  }[];
  readonly matched: number;
  readonly generatedAt: number;
}

const isWindow = (v: string | null): v is FailureWindow => v !== null && (FAILURE_WINDOWS as readonly string[]).includes(v);

/** The page state a URL carries; an unknown window falls back to the default, unknown keys are ignored. */
export function queryFromParams(params: URLSearchParams): FailureQuery {
  const w = params.get("window");
  const filter: Partial<Record<FilterKey, string>> = {};
  for (const k of FILTER_KEYS) {
    const v = params.get(k);
    if (v !== null && v.trim() !== "") filter[k] = v;
  }
  return { window: isWindow(w) ? w : DEFAULT_WINDOW, filter };
}

/** Query string for a state (`?window=30d&model=x`); the default window is left out, empty state is `""`. */
export function paramsOf(q: FailureQuery): string {
  const p = new URLSearchParams();
  if (q.window !== DEFAULT_WINDOW) p.set("window", q.window);
  for (const k of FILTER_KEYS) {
    const v = q.filter[k];
    if (v !== undefined && v !== "") p.set(k, v);
  }
  const s = p.toString();
  return s === "" ? "" : `?${s}`;
}

/** Page link for a state. */
export function failuresHref(q: FailureQuery): string {
  return `/runs/failures${paramsOf(q)}`;
}

/** The state with one filter key set (a number was clicked); the same key twice clears it. */
export function withFilter(q: FailureQuery, key: FilterKey, value: string): FailureQuery {
  const next: Partial<Record<FilterKey, string>> = { ...q.filter };
  if (next[key] === value) delete next[key];
  else next[key] = value;
  return { window: q.window, filter: next };
}

/** The state without one filter key. */
export function withoutFilter(q: FailureQuery, key: FilterKey): FailureQuery {
  const next: Partial<Record<FilterKey, string>> = { ...q.filter };
  delete next[key];
  return { window: q.window, filter: next };
}

/** The state in another window, keeping the filters. */
export function withWindow(q: FailureQuery, window: FailureWindow): FailureQuery {
  return { window, filter: q.filter };
}

/** API query string for a state (always carries the window). */
export function apiQueryOf(q: FailureQuery): string {
  const p = new URLSearchParams({ window: q.window });
  for (const k of FILTER_KEYS) {
    const v = q.filter[k];
    if (v !== undefined && v !== "") p.set(k, v);
  }
  return `?${p.toString()}`;
}

/** Fetch the failure view; throws on a network or server error. */
export async function fetchFailures(q: FailureQuery, fetchImpl: (url: string) => Promise<Response> = (u) => fetch(u)): Promise<FailureView> {
  const res = await fetchImpl(`${CORTEX_SERVER_URL}/api/runs/failures${apiQueryOf(q)}`);
  if (!res.ok) throw new Error(`Server returned ${res.status}`);
  return (await res.json()) as FailureView;
}

/** The run page, where the "Why it ended" card is. */
export function runHref(runId: string): string {
  return `/run/${encodeURIComponent(runId)}`;
}

/** Window label for headings. */
export function windowLabel(w: FailureWindow): string {
  return w === "7d" ? "the last 7 days" : w === "30d" ? "the last 30 days" : "all recorded runs";
}

/** Short window label for the switcher. */
export function windowShortLabel(w: FailureWindow): string {
  return w === "7d" ? "7 days" : w === "30d" ? "30 days" : "All";
}

/** Who-is-at-fault labels, in display order. */
export const VERDICTS = [
  { id: "harness", label: "Harness", hint: "The framework's own setup or loop likely caused it: guards, tool surface, termination." },
  { id: "model", label: "Model", hint: "The model's output likely caused it: a wrong argument, a wrong answer, a refusal." },
  { id: "environment", label: "Environment", hint: "Something outside the agent: a provider error, a network failure, a timeout." },
  { id: "unattributed", label: "Unattributed", hint: "The trace does not say who is at fault, or the run only looked wrong." },
] as const satisfies readonly { id: keyof VerdictSplit; label: string; hint: string }[];

/** `verdict` word for a verdict id; unknown ids show as reported. */
export function verdictLabel(id: string): string {
  return VERDICTS.find((v) => v.id === id)?.label ?? (id === "not-failed" ? "Not failed" : id);
}

/** Outcome word for a run row. */
export function outcomeLabel(o: OutcomeClass): string {
  switch (o) {
    case "failed":
      return "Failed";
    case "flagged":
      return "Succeeded, doubted";
    case "interrupted":
      return "Stopped";
    case "unclear":
      return "Unclear";
    case "ok":
      return "Succeeded";
  }
}

/** A run's start as `YYYY-MM-DD HH:MM` in the viewer's time zone; `unknown time` with no recorded start. */
export function startedLabel(ms: number): string {
  if (!(ms > 0)) return "unknown time";
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** A 0..1 rate as a whole percent; `<1%` for a nonzero sliver. */
export function percent(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return "0%";
  return rate < 0.01 ? "<1%" : `${Math.round(rate * 100)}%`;
}

/**
 * The honest sample line: how many traces the window holds, how many became runs, and
 * whether the read was capped or ran out of time. Never implies more than was read.
 */
export function sampleLine(view: FailureView): string {
  const s = view.sample;
  const n = (v: number): string => v.toLocaleString("en-US");
  if (s.considered === 0) return `No traces recorded in ${windowLabel(view.window)}.`;
  const base = `Based on ${n(s.considered)} trace${s.considered === 1 ? "" : "s"} in ${windowLabel(view.window)}, ${n(s.analysed)} analysed as runs`;
  const extra: string[] = [];
  if (s.capped) extra.push(`only the newest ${n(s.limit)} were read`);
  if (s.partial) extra.push("the read stopped at its time limit, so older runs are missing");
  if (s.skipped > 0 && !s.partial) extra.push(`${n(s.skipped)} skipped: sub-agent runs, direct model calls or unreadable files`);
  return `${base}${extra.length ? `; ${extra.join("; ")}` : ""}.`;
}

/** One stacked-bar segment. */
export interface StackSegment {
  readonly id: keyof VerdictSplit;
  readonly label: string;
  readonly count: number;
  /** Share of the bar, 0..1. */
  readonly share: number;
}

/** Verdict split as ordered, non-empty bar segments. */
export function stackSegments(split: VerdictSplit): StackSegment[] {
  const total = VERDICTS.reduce((n, v) => n + split[v.id], 0);
  return VERDICTS.filter((v) => split[v.id] > 0).map((v) => ({ id: v.id, label: v.label, count: split[v.id], share: total === 0 ? 0 : split[v.id] / total }));
}

/** Width of a horizontal bar as a percent of the widest value; a nonzero value is never thinner than 2%. */
export function barPercent(value: number, max: number): number {
  if (!(max > 0) || !(value > 0)) return 0;
  return Math.min(100, Math.max(2, (value / max) * 100));
}

/** One day column of the trend chart. */
export interface TrendBar {
  readonly day: string;
  readonly x: number;
  readonly width: number;
  /** Full column height (all runs that day). */
  readonly runsHeight: number;
  /** Problem runs, drawn from the bottom of the column. */
  readonly problemsHeight: number;
  readonly runs: number;
  readonly problems: number;
}

/** Geometry for the trend chart: one column per day, scaled to the busiest day. */
export function trendBars(points: FailureView["report"]["trend"], width: number, height: number): TrendBar[] {
  if (points.length === 0) return [];
  const max = Math.max(1, ...points.map((p) => p.runs));
  const slot = width / points.length;
  const w = Math.max(1, slot * 0.72);
  return points.map((p, i) => ({
    day: p.day,
    x: i * slot + (slot - w) / 2,
    width: w,
    runsHeight: p.runs === 0 ? 0 : Math.max(2, (p.runs / max) * height),
    problemsHeight: p.problems === 0 ? 0 : Math.max(2, (p.problems / max) * height),
    runs: p.runs,
    problems: p.problems,
  }));
}

/** Screen-reader sentence for the trend chart. */
export function describeTrend(points: FailureView["report"]["trend"]): string {
  if (points.length === 0) return "No runs to chart.";
  const runs = points.reduce((n, p) => n + p.runs, 0);
  const problems = points.reduce((n, p) => n + p.problems, 0);
  const first = points[0]?.day ?? "";
  const last = points[points.length - 1]?.day ?? "";
  return `${problems} of ${runs} runs failed or were doubted between ${first} and ${last}.`;
}

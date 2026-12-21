/**
 * Saved eval cases: the client and wording over `/api/evals` (server `api/evals.ts`).
 *
 * A case pins a finished run: its task, its secret-free config and what it must do (expectations).
 * Running a case starts a new run through the Rerun path and grades it; a set run is a regression
 * suite whose pass rate is read over time. Everything a person reads here (verdict words, expectation
 * sentences, progress and trend labels) lives in this file so the components only draw it. Pure apart
 * from the fetchers.
 */
import { CORTEX_SERVER_URL } from "$lib/constants.js";
import type { RunChanges } from "$lib/rerun-lineage.js";

// ── Wire shapes (mirror the server) ──────────────────────────────────────────

/** One check a case holds. */
export type Expectation =
  | { readonly kind: "output-equals"; readonly value: string; readonly caseInsensitive?: boolean }
  | { readonly kind: "includes"; readonly value: string; readonly caseInsensitive?: boolean }
  | { readonly kind: "excludes"; readonly value: string; readonly caseInsensitive?: boolean }
  | { readonly kind: "regex"; readonly pattern: string; readonly flags?: string }
  | { readonly kind: "tool-called"; readonly tool: string }
  | { readonly kind: "tool-not-called"; readonly tool: string }
  | { readonly kind: "max-iterations"; readonly value: number }
  | { readonly kind: "max-cost-usd"; readonly value: number }
  | { readonly kind: "rubric"; readonly criterion: string }
  | { readonly kind: "structured-output"; readonly jsonSchema?: Readonly<Record<string, unknown>> };

export type ExpectationKind = Expectation["kind"];
export type CheckVerdict = "pass" | "fail" | "inconclusive" | "skipped";
export type ResultVerdict = "pass" | "fail" | "inconclusive" | "error";

export interface CheckResult {
  readonly expectation: Expectation;
  readonly verdict: CheckVerdict;
  readonly detail: string;
}

export interface LedgerDimensionScore {
  readonly dimension:
    | "context-efficiency-ratio"
    | "verification-cost-overhead"
    | "trajectory-recovery-rate"
    | "memory-hygiene-index";
  readonly score: number;
  readonly details?: string;
  readonly scoreState?: "measured" | "inconclusive";
  readonly inconclusiveReason?: string;
}

export interface EvalResult {
  readonly id: number;
  readonly caseId: string;
  readonly setId: string;
  readonly batchId: string;
  readonly batchKind: "case" | "set";
  readonly runId?: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly verdict: ResultVerdict;
  readonly error?: string;
  readonly checks: readonly CheckResult[];
  readonly costUsd: number;
  readonly judgeCostUsd: number;
  readonly costComplete: boolean;
  readonly iterations: number;
  readonly provider?: string;
  readonly model?: string;
  readonly override?: RunChanges;
  readonly outputExcerpt?: string;
  readonly ledgerDimensions?: readonly LedgerDimensionScore[];
  readonly tokensUsed?: number;
  readonly billedTokens?: number;
  readonly cacheReadTokens?: number;
}

export type GateDecision = "default-on" | "opt-in" | "reject" | "underpowered";

export interface EvalSetGateResponse {
  readonly setId: string;
  readonly setName: string;
  readonly baselineBatchId: string;
  readonly candidateBatchId: string;
  readonly exitCode: number;
  readonly note?: string;
  readonly verdict: {
    readonly decision: GateDecision;
    readonly rationale: string;
    readonly partial: boolean;
    readonly aggregate: {
      readonly liftPp: number;
      readonly tokenOverheadPct: number;
      readonly billedTokenOverheadPct: number;
      readonly tiersCovered: number;
    };
  };
  readonly btps: {
    readonly baselineBilledTokens: number;
    readonly candidateBilledTokens: number;
    readonly baselineSolved: number;
    readonly candidateSolved: number;
    readonly baselineBtps: number | null;
    readonly candidateBtps: number | null;
    readonly deltaPct: number | null;
  };
}

export interface CaseConfig {
  readonly provider?: string;
  readonly model?: string;
  readonly strategy?: string;
  readonly maxIterations?: number;
  readonly tools: number;
  readonly workspace?: string;
}

export interface HistoryDot {
  readonly id: number;
  readonly at: number;
  readonly verdict: ResultVerdict;
  readonly model?: string;
}

export interface EvalCase {
  readonly id: string;
  readonly setId: string;
  readonly name: string;
  readonly task: string;
  readonly expectations: readonly Expectation[];
  readonly sourceRunId?: string;
  readonly config: CaseConfig;
  readonly latest?: EvalResult;
  /** Newest first. */
  readonly history: readonly HistoryDot[];
}

export interface TrendPoint {
  readonly batchId: string;
  readonly at: number;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly inconclusive: number;
  readonly errored: number;
  readonly passRate: number;
}

export interface SetSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly caseCount: number;
  readonly updatedAt: number;
  readonly lastRun?: TrendPoint;
}

export interface SetDetail {
  readonly set: { readonly id: string; readonly name: string; readonly description: string };
  readonly cases: readonly EvalCase[];
  /** Oldest first. */
  readonly trend: readonly TrendPoint[];
  readonly limits: { readonly maxCases: number; readonly maxConcurrency: number };
}

export interface BatchState {
  readonly batchId: string;
  readonly kind: "case" | "set";
  readonly setId: string;
  readonly total: number;
  readonly done: number;
  readonly status: "running" | "done" | "cancelled";
}

/** What "Save as eval case" would store, before saving. */
export interface CaseDraft {
  readonly task: string;
  readonly name: string;
  readonly config: CaseConfig;
  /** Paths left out because they held a credential (never values). */
  readonly dropped: readonly string[];
  /** What the case does not pin (a run reported from outside Cortex has no recorded tool set). */
  readonly notes?: readonly string[];
  readonly sourceRunId?: string;
  readonly output?: string;
  readonly iterations?: number;
  readonly costUsd?: number;
  readonly toolsCalled?: readonly string[];
  readonly suggested: readonly Expectation[];
}

/** Where a case is saved from. */
export type CaseSource = { readonly runId: string } | { readonly sessionId: string; readonly turnId: number };

// ── Words ────────────────────────────────────────────────────────────────────

/** Badge tone and sentence-case label of a verdict. `error` is a run that could not be graded; `inconclusive` is a check that could not be decided. */
export function verdictView(v: ResultVerdict | CheckVerdict): { readonly label: string; readonly tone: "ok" | "bad" | "warn" | "neutral" } {
  switch (v) {
    case "pass": return { label: "Passed", tone: "ok" };
    case "fail": return { label: "Failed", tone: "bad" };
    case "inconclusive": return { label: "Undecided", tone: "warn" };
    case "error": return { label: "Not graded", tone: "warn" };
    case "skipped": return { label: "Not asked", tone: "neutral" };
  }
}

const q = (s: string, n = 60): string => `“${s.length > n ? `${s.slice(0, n - 1)}…` : s}”`;

/** One sentence for an expectation: "Output includes “42”". */
export function describeExpectation(e: Expectation): string {
  switch (e.kind) {
    case "includes": return `Output includes ${q(e.value)}${e.caseInsensitive ? " (any case)" : ""}`;
    case "excludes": return `Output does not include ${q(e.value)}${e.caseInsensitive ? " (any case)" : ""}`;
    case "output-equals": return `Output equals ${q(e.value)}${e.caseInsensitive ? " (any case)" : ""}`;
    case "regex": return `Output matches /${e.pattern}/${e.flags ?? ""}`;
    case "tool-called": return `Calls ${e.tool}`;
    case "tool-not-called": return `Never calls ${e.tool}`;
    case "max-iterations": return `At most ${e.value} iteration${e.value === 1 ? "" : "s"}`;
    case "max-cost-usd": return `Costs at most $${e.value}`;
    case "rubric": return `A reader finds: ${q(e.criterion, 90)}`;
    case "structured-output": return `Matches JSON Schema ${q(JSON.stringify(e.jsonSchema ?? {}), 70)}`;
  }
}

/** Compact display label for each of the 4 deterministic zero-token RunLedger dimensions. */
export function ledgerDimensionLabel(dimension: LedgerDimensionScore["dimension"]): string {
  switch (dimension) {
    case "context-efficiency-ratio": return "Context Eff";
    case "verification-cost-overhead": return "Verify Cost";
    case "trajectory-recovery-rate": return "Recovery";
    case "memory-hygiene-index": return "Mem Hygiene";
  }
}

/** Tone and sentence-case label for a canonical C4 gate decision. */
export function gateDecisionView(decision: GateDecision): { readonly label: string; readonly tone: "ok" | "bad" | "warn" | "neutral" } {
  switch (decision) {
    case "default-on": return { label: "Gate passed", tone: "ok" };
    case "opt-in": return { label: "Opt-in (no regression)", tone: "neutral" };
    case "underpowered": return { label: "Underpowered", tone: "warn" };
    case "reject": return { label: "Regression rejected", tone: "bad" };
  }
}

/** How one kind appears in the editor: its label and what its single field holds. */
export interface KindView {
  readonly kind: ExpectationKind;
  readonly label: string;
  readonly field: "text" | "pattern" | "tool" | "whole" | "amount" | "criterion" | "schema";
  readonly placeholder: string;
}

export const KIND_VIEWS: readonly KindView[] = [
  { kind: "includes", label: "Output includes", field: "text", placeholder: "text the answer must contain" },
  { kind: "excludes", label: "Output does not include", field: "text", placeholder: "text the answer must not contain" },
  { kind: "output-equals", label: "Output equals", field: "text", placeholder: "the exact answer" },
  { kind: "regex", label: "Output matches pattern", field: "pattern", placeholder: "regular expression, e.g. \\d{4}" },
  { kind: "tool-called", label: "Calls tool", field: "tool", placeholder: "tool name, e.g. web-search" },
  { kind: "tool-not-called", label: "Never calls tool", field: "tool", placeholder: "tool name, e.g. shell-execute" },
  { kind: "max-iterations", label: "At most iterations", field: "whole", placeholder: "e.g. 5" },
  { kind: "max-cost-usd", label: "Costs at most (USD)", field: "amount", placeholder: "e.g. 0.05" },
  { kind: "rubric", label: "A reader finds that", field: "criterion", placeholder: "a criterion a reader can judge, e.g. the answer is polite" },
  { kind: "structured-output", label: "Matches JSON Schema", field: "schema", placeholder: '{"type":"object","required":["answer"]}' },
];

export const kindView = (k: ExpectationKind): KindView => KIND_VIEWS.find((v) => v.kind === k) ?? KIND_VIEWS[0]!;

// ── The editor's rows ────────────────────────────────────────────────────────

/** One editable row: the kind and the text of its single field. Text for every kind keeps the row simple to edit. */
export interface ExpectationRow {
  readonly key: number;
  readonly kind: ExpectationKind;
  readonly value: string;
  readonly caseInsensitive: boolean;
}

let rowKey = 0;
/** A fresh row. */
export const newRow = (kind: ExpectationKind = "includes", value = "", caseInsensitive = false): ExpectationRow => ({ key: ++rowKey, kind, value, caseInsensitive });

/** The row for an existing expectation. */
export function rowOfExpectation(e: Expectation): ExpectationRow {
  switch (e.kind) {
    case "includes":
    case "excludes":
    case "output-equals": return newRow(e.kind, e.value, e.caseInsensitive === true);
    case "regex": return newRow("regex", e.pattern);
    case "tool-called":
    case "tool-not-called": return newRow(e.kind, e.tool);
    case "max-iterations":
    case "max-cost-usd": return newRow(e.kind, String(e.value));
    case "rubric": return newRow("rubric", e.criterion);
    case "structured-output": return newRow("structured-output", JSON.stringify(e.jsonSchema ?? {}));
  }
}

export type RowsCheck =
  | { readonly ok: true; readonly expectations: readonly Expectation[] }
  | { readonly ok: false; readonly error: string };

/**
 * The expectations the rows stand for, or the first problem in words. Blank rows are ignored; none at
 * all is a problem (a case with no check can never fail). The server checks again: this only spares a round trip.
 */
export function expectationsOfRows(rows: readonly ExpectationRow[]): RowsCheck {
  const out: Expectation[] = [];
  for (const r of rows) {
    const v = r.value.trim();
    if (v === "") continue;
    const at = `${kindView(r.kind).label} “${v.length > 24 ? `${v.slice(0, 23)}…` : v}”`;
    switch (r.kind) {
      case "includes":
      case "excludes":
      case "output-equals":
        out.push({ kind: r.kind, value: r.value, ...(r.caseInsensitive ? { caseInsensitive: true as const } : {}) });
        break;
      case "regex":
        try {
          new RegExp(v);
        } catch {
          return { ok: false, error: `${at}: this is not a valid regular expression.` };
        }
        out.push({ kind: "regex", pattern: v });
        break;
      case "tool-called":
      case "tool-not-called":
        out.push({ kind: r.kind, tool: v });
        break;
      case "max-iterations": {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 1000) return { ok: false, error: `${at}: use a whole number from 1 to 1000.` };
        out.push({ kind: "max-iterations", value: n });
        break;
      }
      case "max-cost-usd": {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) return { ok: false, error: `${at}: use a number of dollars, 0 or more.` };
        out.push({ kind: "max-cost-usd", value: n });
        break;
      }
      case "rubric":
        out.push({ kind: "rubric", criterion: v });
        break;
      case "structured-output": {
        let parsed: unknown;
        try {
          parsed = JSON.parse(v);
        } catch {
          return { ok: false, error: `${at}: enter a valid JSON Schema object.` };
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return { ok: false, error: `${at}: JSON Schema must be a JSON object.` };
        }
        out.push({ kind: "structured-output", jsonSchema: parsed as Record<string, unknown> });
        break;
      }
    }
  }
  if (out.length === 0) return { ok: false, error: "Add at least one expectation: a case with no check can never fail." };
  return { ok: true, expectations: out };
}

// ── Results, progress and trend ─────────────────────────────────────────────

/** "3 of 4 checks passed" (not-asked checks are not counted). */
export function checksSummary(checks: readonly CheckResult[]): string {
  const asked = checks.filter((c) => c.verdict !== "skipped");
  return `${asked.filter((c) => c.verdict === "pass").length} of ${asked.length} check${asked.length === 1 ? "" : "s"} passed`;
}

/** "42%" for a 0..1 pass rate. */
export const passRateLabel = (rate: number): string => `${Math.round(rate * 100)}%`;

/** "2 of 5 cases" while a batch runs. */
export const progressLabel = (b: Pick<BatchState, "done" | "total">): string => `${b.done} of ${b.total} case${b.total === 1 ? "" : "s"}`;

/** What a set run's last point says: "4 of 5 passed (80%)". */
export const trendPointLabel = (p: TrendPoint): string => `${p.passed} of ${p.total} passed (${passRateLabel(p.passRate)})`;

/** Whether the latest result is worse than the one before it: a regression to flag. */
export function regressed(history: readonly HistoryDot[]): boolean {
  const [now, before] = history;
  return now?.verdict !== "pass" && now !== undefined && before?.verdict === "pass";
}

/** One bar of the pass-rate chart. */
export interface TrendBar {
  readonly batchId: string;
  readonly x: number;
  readonly width: number;
  readonly height: number;
  readonly label: string;
}

/** Bars for the pass-rate chart in a `width` x `height` box: one per set run, scaled 0..100%, never under 2 high (0% stays visible as a tick). */
export function trendBars(points: readonly TrendPoint[], width: number, height: number): TrendBar[] {
  if (points.length === 0) return [];
  const slot = width / Math.max(points.length, 12);
  const bar = Math.max(4, slot * 0.7);
  return points.map((p, i) => ({ batchId: p.batchId, x: i * slot + (slot - bar) / 2, width: bar, height: Math.max(2, p.passRate * height), label: trendPointLabel(p) }));
}

/** Whether any result of a batch needs a person: a failure, an undecided check or a run that could not be graded. */
export const needsAttention = (rs: readonly Pick<EvalResult, "verdict">[]): boolean => rs.some((r) => r.verdict !== "pass");

// ── Client ───────────────────────────────────────────────────────────────────

type FetchFn = typeof fetch;
export type Reply<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: string };

async function call<T>(method: string, path: string, body: unknown, fetchFn: FetchFn): Promise<Reply<T>> {
  try {
    const res = await fetchFn(`${CORTEX_SERVER_URL}/api/evals${path}`, {
      method,
      ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    return res.ok ? { ok: true, data } : { ok: false, error: data.error ?? `The server answered ${res.status}.` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

const enc = encodeURIComponent;

export const fetchSets = (f: FetchFn = fetch) => call<{ sets: readonly SetSummary[] }>("GET", "/sets", undefined, f);
export const fetchSet = (id: string, f: FetchFn = fetch) => call<SetDetail>("GET", `/sets/${enc(id)}`, undefined, f);
export const createSet = (name: string, description: string, f: FetchFn = fetch) => call<{ id: string }>("POST", "/sets", { name, ...(description ? { description } : {}) }, f);
export const deleteSet = (id: string, f: FetchFn = fetch) => call<{ ok: true }>("DELETE", `/sets/${enc(id)}`, undefined, f);
export const renameSet = (id: string, name: string, f: FetchFn = fetch) => call<{ ok: true }>("PATCH", `/sets/${enc(id)}`, { name }, f);

/** What "Save as eval case" would store for a run or chat turn. */
export function fetchDraft(src: CaseSource, f: FetchFn = fetch): Promise<Reply<CaseDraft>> {
  const qs = "runId" in src ? `runId=${enc(src.runId)}` : `sessionId=${enc(src.sessionId)}&turnId=${src.turnId}`;
  return call<CaseDraft>("GET", `/draft?${qs}`, undefined, f);
}

/** Save a case into a set from a source, or typed in when there is none. */
export function createCase(setId: string, body: { readonly name?: string; readonly task?: string; readonly expectations: readonly Expectation[]; readonly source?: CaseSource }, f: FetchFn = fetch) {
  const { source, ...rest } = body;
  return call<{ id: string; dropped: readonly string[] }>("POST", `/sets/${enc(setId)}/cases`, { ...rest, ...(source ?? {}) }, f);
}

export const updateCase = (id: string, patch: { readonly name?: string; readonly task?: string; readonly expectations?: readonly Expectation[] }, f: FetchFn = fetch) => call<{ ok: true }>("PATCH", `/cases/${enc(id)}`, patch, f);
export const deleteCase = (id: string, f: FetchFn = fetch) => call<{ ok: true }>("DELETE", `/cases/${enc(id)}`, undefined, f);
export const fetchCaseResults = (id: string, f: FetchFn = fetch) => call<{ results: readonly EvalResult[] }>("GET", `/cases/${enc(id)}/results`, undefined, f);

/** Run one case, optionally with provider, model, strategy or iteration cap changed. Answers the batch to poll. */
export const runCase = (id: string, changes: RunChanges, f: FetchFn = fetch) => call<BatchState>("POST", `/cases/${enc(id)}/run`, changes, f);
/** Run every case of a set (a regression run), `concurrency` at a time. */
export const runSet = (id: string, changes: RunChanges, concurrency: number, f: FetchFn = fetch) => call<BatchState>("POST", `/sets/${enc(id)}/run`, { ...changes, concurrency }, f);
export const fetchBatch = (id: string, f: FetchFn = fetch) => call<{ batch: BatchState | null; results: readonly EvalResult[] }>("GET", `/batches/${enc(id)}`, undefined, f);
export const cancelBatch = (id: string, f: FetchFn = fetch) => call<{ ok: true }>("POST", `/batches/${enc(id)}/cancel`, {}, f);
/** Evaluate the canonical `@reactive-agents/eval` C4 regression gate on a set. */
export const runSetGate = (
  id: string,
  body: { readonly baselineBatchId?: string; readonly candidateBatchId?: string; readonly metric?: string } = {},
  f: FetchFn = fetch,
) => call<EvalSetGateResponse>("POST", `/sets/${enc(id)}/gate`, body, f);

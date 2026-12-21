/**
 * Saved eval cases: case sets, cases and their graded results (`services/eval-expectations.ts` grades,
 * `services/eval-runner.ts` runs, `api/evals.ts` serves). All additive tables created by `applySchema`.
 *
 * A case holds a task, a launch snapshot that is already secret-free (`services/eval-case-source.ts`
 * builds it) and its expectations. A result is one graded run of one case, linked to the
 * `cortex_runs` row the run produced; the results of one "run set" share a `batch_id`.
 */
import type { CortexDb } from "./toolset-queries.js";
import { parseExpectations, type CaseVerdict, type CheckResult, type Expectation } from "../services/eval-expectations.js";
import type { EvalLedgerDimensionItem } from "../services/eval-ledger-projection.js";

type Database = CortexDb;

/** Caps: a set is a regression suite someone reads and pays for, not a dataset. */
export const MAX_SETS = 100;
export const MAX_CASES_PER_SET = 50;
export const MAX_NAME = 120;
export const MAX_DESCRIPTION = 1_000;

export interface EvalSetRow {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface EvalCaseRow {
  readonly id: string;
  readonly setId: string;
  readonly name: string;
  readonly task: string;
  /** The secret-free launch snapshot a run of this case starts from (`LaunchParams`, with `prompt` = the task). */
  readonly launch: Record<string, unknown>;
  readonly expectations: readonly Expectation[];
  /** The run (or chat turn run) this case was saved from; the run may since have been deleted. */
  readonly sourceRunId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** `error` is a run that could not be graded (it failed, was stopped, held at a gate, or timed out). */
export type ResultVerdict = CaseVerdict | "error";

export interface EvalResultRow {
  readonly id: number;
  readonly caseId: string;
  readonly setId: string;
  readonly batchId: string;
  readonly batchKind: "case" | "set";
  /** The Cortex run this result graded; absent when the run never started. */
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
  /** The Rerun-style changes this run applied over the case's saved config. */
  readonly override?: Record<string, unknown>;
  readonly outputExcerpt?: string;
  /** The 4 deterministic zero-token `RunLedger` dimensions from `@reactive-agents/eval`. */
  readonly ledgerDimensions?: readonly EvalLedgerDimensionItem[];
  readonly tokensUsed?: number;
  readonly billedTokens?: number;
  readonly cacheReadTokens?: number;
}

export type NewEvalResult = Omit<EvalResultRow, "id">;

const parseJson = (s: string | null | undefined): unknown => {
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Additive C4 columns on `cortex_eval_results` (safe on pre-existing DBs). */
export function ensureEvalResultsC4Columns(db: Database): void {
  const cols = (db.prepare("PRAGMA table_info(cortex_eval_results)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!cols.includes("ledger_dimensions_json")) db.exec("ALTER TABLE cortex_eval_results ADD COLUMN ledger_dimensions_json TEXT");
  if (!cols.includes("tokens_used")) db.exec("ALTER TABLE cortex_eval_results ADD COLUMN tokens_used INTEGER NOT NULL DEFAULT 0");
  if (!cols.includes("billed_tokens")) db.exec("ALTER TABLE cortex_eval_results ADD COLUMN billed_tokens INTEGER NOT NULL DEFAULT 0");
  if (!cols.includes("cache_read_tokens")) db.exec("ALTER TABLE cortex_eval_results ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0");
}

// ── Sets ──────────────────────────────────────────────────────────────────────

interface SetDbRow { id: string; name: string; description: string; created_at: number; updated_at: number }
const setOf = (r: SetDbRow): EvalSetRow => ({ id: r.id, name: r.name, description: r.description, createdAt: r.created_at, updatedAt: r.updated_at });

export const countSets = (db: Database): number => (db.prepare("SELECT COUNT(*) AS n FROM cortex_eval_sets").get() as { n: number }).n;

export function listSets(db: Database): EvalSetRow[] {
  return (db.prepare("SELECT * FROM cortex_eval_sets ORDER BY updated_at DESC").all() as SetDbRow[]).map(setOf);
}

export function getSet(db: Database, id: string): EvalSetRow | null {
  const r = db.prepare("SELECT * FROM cortex_eval_sets WHERE id = ?").get(id) as SetDbRow | null;
  return r ? setOf(r) : null;
}

export function insertSet(db: Database, set: { id: string; name: string; description: string }): void {
  const now = Date.now();
  db.prepare("INSERT INTO cortex_eval_sets (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(set.id, set.name, set.description, now, now);
}

export function updateSet(db: Database, id: string, patch: { name?: string; description?: string }): boolean {
  const cur = getSet(db, id);
  if (!cur) return false;
  db.prepare("UPDATE cortex_eval_sets SET name = ?, description = ?, updated_at = ? WHERE id = ?").run(patch.name ?? cur.name, patch.description ?? cur.description, Date.now(), id);
  return true;
}

/** Delete a set with its cases and results (explicit, so it does not depend on foreign keys being enforced). */
export function deleteSet(db: Database, id: string): boolean {
  db.prepare("DELETE FROM cortex_eval_results WHERE set_id = ?").run(id);
  db.prepare("DELETE FROM cortex_eval_cases WHERE set_id = ?").run(id);
  return db.prepare("DELETE FROM cortex_eval_sets WHERE id = ?").run(id).changes > 0;
}

const touchSet = (db: Database, id: string): void => {
  db.prepare("UPDATE cortex_eval_sets SET updated_at = ? WHERE id = ?").run(Date.now(), id);
};

// ── Cases ─────────────────────────────────────────────────────────────────────

interface CaseDbRow {
  id: string; set_id: string; name: string; task: string; launch_json: string; expectations_json: string;
  source_run_id: string | null; created_at: number; updated_at: number;
}

function caseOf(r: CaseDbRow): EvalCaseRow {
  const launch = parseJson(r.launch_json);
  const parsed = parseExpectations(parseJson(r.expectations_json));
  return {
    id: r.id,
    setId: r.set_id,
    name: r.name,
    task: r.task,
    launch: isRecord(launch) ? launch : { prompt: r.task },
    expectations: parsed.ok ? parsed.expectations : [],
    ...(r.source_run_id ? { sourceRunId: r.source_run_id } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export const countCases = (db: Database, setId: string): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM cortex_eval_cases WHERE set_id = ?").get(setId) as { n: number }).n;

export function listCases(db: Database, setId: string): EvalCaseRow[] {
  return (db.prepare("SELECT * FROM cortex_eval_cases WHERE set_id = ? ORDER BY created_at ASC, rowid ASC").all(setId) as CaseDbRow[]).map(caseOf);
}

export function getCase(db: Database, id: string): EvalCaseRow | null {
  const r = db.prepare("SELECT * FROM cortex_eval_cases WHERE id = ?").get(id) as CaseDbRow | null;
  return r ? caseOf(r) : null;
}

export function insertCase(db: Database, c: Omit<EvalCaseRow, "createdAt" | "updatedAt">): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO cortex_eval_cases (id, set_id, name, task, launch_json, expectations_json, source_run_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(c.id, c.setId, c.name, c.task, JSON.stringify(c.launch), JSON.stringify(c.expectations), c.sourceRunId ?? null, now, now);
  touchSet(db, c.setId);
}

export function updateCase(db: Database, id: string, patch: { name?: string; task?: string; launch?: Record<string, unknown>; expectations?: readonly Expectation[] }): boolean {
  const cur = getCase(db, id);
  if (!cur) return false;
  db.prepare("UPDATE cortex_eval_cases SET name = ?, task = ?, launch_json = ?, expectations_json = ?, updated_at = ? WHERE id = ?").run(
    patch.name ?? cur.name,
    patch.task ?? cur.task,
    JSON.stringify(patch.launch ?? cur.launch),
    JSON.stringify(patch.expectations ?? cur.expectations),
    Date.now(),
    id,
  );
  touchSet(db, cur.setId);
  return true;
}

export function deleteCase(db: Database, id: string): boolean {
  const cur = getCase(db, id);
  if (!cur) return false;
  db.prepare("DELETE FROM cortex_eval_results WHERE case_id = ?").run(id);
  db.prepare("DELETE FROM cortex_eval_cases WHERE id = ?").run(id);
  touchSet(db, cur.setId);
  return true;
}

// ── Results ───────────────────────────────────────────────────────────────────

interface ResultDbRow {
  id: number; case_id: string; set_id: string; batch_id: string; batch_kind: string; run_id: string | null;
  started_at: number; finished_at: number; verdict: string; error: string | null; checks_json: string;
  cost_usd: number; judge_cost_usd: number; cost_complete: number; iterations: number;
  provider: string | null; model: string | null; override_json: string | null; output_excerpt: string | null;
  ledger_dimensions_json: string | null;
  tokens_used: number | null;
  billed_tokens: number | null;
  cache_read_tokens: number | null;
}

const VERDICTS: ReadonlySet<string> = new Set(["pass", "fail", "inconclusive", "error"]);

function resultOf(r: ResultDbRow): EvalResultRow {
  const checks = parseJson(r.checks_json);
  const override = parseJson(r.override_json);
  const ledgerDims = parseJson(r.ledger_dimensions_json);
  return {
    id: r.id,
    caseId: r.case_id,
    setId: r.set_id,
    batchId: r.batch_id,
    batchKind: r.batch_kind === "set" ? "set" : "case",
    ...(r.run_id ? { runId: r.run_id } : {}),
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    verdict: VERDICTS.has(r.verdict) ? (r.verdict as ResultVerdict) : "error",
    ...(r.error ? { error: r.error } : {}),
    checks: Array.isArray(checks) ? (checks as CheckResult[]) : [],
    costUsd: r.cost_usd,
    judgeCostUsd: r.judge_cost_usd,
    costComplete: r.cost_complete !== 0,
    iterations: r.iterations,
    ...(r.provider ? { provider: r.provider } : {}),
    ...(r.model ? { model: r.model } : {}),
    ...(isRecord(override) ? { override } : {}),
    ...(r.output_excerpt ? { outputExcerpt: r.output_excerpt } : {}),
    ...(Array.isArray(ledgerDims) ? { ledgerDimensions: ledgerDims as EvalLedgerDimensionItem[] } : {}),
    ...(typeof r.tokens_used === "number" ? { tokensUsed: r.tokens_used } : {}),
    ...(typeof r.billed_tokens === "number" ? { billedTokens: r.billed_tokens } : {}),
    ...(typeof r.cache_read_tokens === "number" ? { cacheReadTokens: r.cache_read_tokens } : {}),
  };
}

export function insertResult(db: Database, r: NewEvalResult): number {
  const res = db
    .prepare(
      `INSERT INTO cortex_eval_results (case_id, set_id, batch_id, batch_kind, run_id, started_at, finished_at, verdict, error, checks_json,
         cost_usd, judge_cost_usd, cost_complete, iterations, provider, model, override_json, output_excerpt,
         ledger_dimensions_json, tokens_used, billed_tokens, cache_read_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      r.caseId, r.setId, r.batchId, r.batchKind, r.runId ?? null, r.startedAt, r.finishedAt, r.verdict, r.error ?? null, JSON.stringify(r.checks),
      r.costUsd, r.judgeCostUsd, r.costComplete ? 1 : 0, r.iterations, r.provider ?? null, r.model ?? null,
      r.override ? JSON.stringify(r.override) : null, r.outputExcerpt ?? null,
      r.ledgerDimensions ? JSON.stringify(r.ledgerDimensions) : null,
      r.tokensUsed ?? 0,
      r.billedTokens ?? 0,
      r.cacheReadTokens ?? 0,
    );
  return Number(res.lastInsertRowid);
}

/** A case's results, newest first. */
export function listResults(db: Database, caseId: string, limit = 30): EvalResultRow[] {
  return (db.prepare("SELECT * FROM cortex_eval_results WHERE case_id = ? ORDER BY id DESC LIMIT ?").all(caseId, limit) as ResultDbRow[]).map(resultOf);
}

/** Every result of one batch, oldest first. */
export function batchResults(db: Database, batchId: string): EvalResultRow[] {
  return (db.prepare("SELECT * FROM cortex_eval_results WHERE batch_id = ? ORDER BY id ASC").all(batchId) as ResultDbRow[]).map(resultOf);
}

/** The newest result of each case in a set, by case id. */
export function latestResultsOfSet(db: Database, setId: string): Map<string, EvalResultRow> {
  const rows = db
    .prepare(
      `SELECT r.* FROM cortex_eval_results r
        WHERE r.set_id = ? AND r.id = (SELECT MAX(id) FROM cortex_eval_results WHERE case_id = r.case_id)`,
    )
    .all(setId) as ResultDbRow[];
  return new Map(rows.map((r) => [r.case_id, resultOf(r)]));
}

/** One point of a set's pass-rate trend: one "run set" batch. */
export interface TrendPoint {
  readonly batchId: string;
  readonly at: number;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly inconclusive: number;
  readonly errored: number;
  /** passed / total, 0..1. */
  readonly passRate: number;
}

/** The last `limit` set runs of a set, oldest first (so a chart reads left to right). */
export function setTrend(db: Database, setId: string, limit = 30): TrendPoint[] {
  const rows = db
    .prepare(
      `SELECT batch_id, MIN(started_at) AS at, COUNT(*) AS total,
              SUM(verdict = 'pass') AS passed, SUM(verdict = 'fail') AS failed,
              SUM(verdict = 'inconclusive') AS inconclusive, SUM(verdict = 'error') AS errored
         FROM cortex_eval_results WHERE set_id = ? AND batch_kind = 'set'
        GROUP BY batch_id ORDER BY at DESC LIMIT ?`,
    )
    .all(setId, limit) as Array<{ batch_id: string; at: number; total: number; passed: number; failed: number; inconclusive: number; errored: number }>;
  return rows
    .map((r) => ({
      batchId: r.batch_id,
      at: r.at,
      total: r.total,
      passed: r.passed,
      failed: r.failed,
      inconclusive: r.inconclusive,
      errored: r.errored,
      passRate: r.total > 0 ? r.passed / r.total : 0,
    }))
    .reverse();
}

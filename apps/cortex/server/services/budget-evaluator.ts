/**
 * Spend budgets: the pure rules (`db/budget-queries.ts` reads and writes, `budget-gate.ts` and
 * `budget-alerts.ts` act on the result). No I/O, no clock reads: `now` is a parameter.
 *
 * A budget caps USD spend over a period for one scope:
 * - scope `global` (every run), `agent` (one saved or gateway agent id) or `model` (`provider/model`,
 *   the cost rollup's model key);
 * - period `run` (one run: enforced by the framework, `.withBudget({ costLimit })`, never by Cortex),
 *   `day` or `month` (UTC calendar windows, the same days the cost rollup groups by).
 *
 * Honesty rules, shared with `services/cost-rollup.ts`:
 * - Spend is the stored run total (`cortex_runs.cost_usd`), the billed truth. A call with no known
 *   price adds no dollars, so an unpriced model never counts as spend (the total is a lower bound and
 *   `complete` says so). A local model costs $0 and is never blocked ({@link isFreeProvider}).
 * - A window state is `warn` at or above `warnPct` of the limit and `exceeded` at or above the limit.
 */
import { LOCAL_PROVIDERS } from "../api/models.js";

export type BudgetScope = "global" | "agent" | "model";
export type BudgetPeriod = "run" | "day" | "month";
export type BudgetState = "ok" | "warn" | "exceeded";

export const BUDGET_SCOPES: readonly BudgetScope[] = ["global", "agent", "model"];
export const BUDGET_PERIODS: readonly BudgetPeriod[] = ["run", "day", "month"];

/** Warn threshold when none is given. */
export const DEFAULT_WARN_PCT = 80;
/** A desk keeps a handful of budgets; the cap keeps the start check and the status read cheap. */
export const MAX_BUDGETS = 50;
/** Largest limit accepted (USD): a typo (an extra zero) is a clear error, not a silent no-op cap. */
export const MAX_LIMIT_USD = 1_000_000;

/** One budget row. */
export interface Budget {
  readonly id: string;
  readonly scope: BudgetScope;
  /** Agent id (scope `agent`) or `provider/model` (scope `model`); null for `global`. */
  readonly scopeId: string | null;
  readonly period: BudgetPeriod;
  readonly limitUsd: number;
  /** Percent of the limit (1-99) at which the budget warns. */
  readonly warnPct: number;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** What a run is about to use (for deciding which budgets apply to it). */
export interface RunTarget {
  readonly agentId?: string | null;
  readonly provider?: string | null;
  readonly model?: string | null;
}

/** `provider/model`, the cost rollup's model key. */
export function modelKeyOf(provider: string | null | undefined, model: string | null | undefined): string | null {
  if (!model) return null;
  return provider ? `${provider}/${model}` : model;
}

/** True for a provider whose runs cost nothing (ollama, litellm, test): never counted, never blocked. */
export function isFreeProvider(provider: string | null | undefined): boolean {
  return provider !== undefined && provider !== null && LOCAL_PROVIDERS.has(provider.trim().toLowerCase());
}

/** Does `budget` cover a run of `target`? Disabled budgets cover nothing. */
export function budgetApplies(budget: Budget, target: RunTarget): boolean {
  if (!budget.enabled) return false;
  if (budget.scope === "global") return true;
  if (budget.scope === "agent") return budget.scopeId !== null && budget.scopeId === target.agentId;
  return budget.scopeId !== null && budget.scopeId === modelKeyOf(target.provider, target.model);
}

/** A UTC calendar window. `key` names it for alert dedupe (`2026-12-02`, `2026-12`). */
export interface BudgetWindow {
  readonly start: number;
  readonly end: number;
  readonly key: string;
}

/** The `day` or `month` window (UTC) containing `now`. */
export function windowOf(period: "day" | "month", now: number): BudgetWindow {
  const d = new Date(now);
  if (period === "day") {
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return { start, end: start + 86_400_000, key: new Date(start).toISOString().slice(0, 10) };
  }
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return { start, end, key: new Date(start).toISOString().slice(0, 7) };
}

/** A window budget measured against its spend. */
export interface BudgetStatus {
  readonly budget: Budget;
  readonly window: BudgetWindow;
  readonly spentUsd: number;
  /** False when a counted run had no known price: `spentUsd` is a lower bound. */
  readonly complete: boolean;
  /** Spend as a percent of the limit (not capped at 100). */
  readonly pct: number;
  readonly remainingUsd: number;
  readonly state: BudgetState;
  /** Spend at the end of the window if the pace so far holds; absent until the window has some history. */
  readonly projectedUsd?: number;
  /** The pace so far crosses the limit before the window ends while the budget is not yet exceeded. */
  readonly projectedToExceed: boolean;
}

/** A fraction of the window that must pass before a pace means anything. */
const MIN_PACE_FRACTION = 0.05;

/** State of `spent` against `limit` with a warn threshold. */
export function stateOf(spentUsd: number, limitUsd: number, warnPct: number): BudgetState {
  if (limitUsd <= 0) return "ok";
  if (spentUsd >= limitUsd) return "exceeded";
  return spentUsd >= (limitUsd * warnPct) / 100 ? "warn" : "ok";
}

/** Measure a `day` or `month` budget at `now` given the spend in its window. Throws nothing; a `run` budget has no window and is not measured here. */
export function evaluateBudget(
  budget: Budget & { readonly period: "day" | "month" },
  spend: { readonly usd: number; readonly complete: boolean },
  now: number,
): BudgetStatus {
  const window = windowOf(budget.period, now);
  const spentUsd = Math.max(0, spend.usd);
  const state = stateOf(spentUsd, budget.limitUsd, budget.warnPct);
  const fraction = (now - window.start) / (window.end - window.start);
  const projectedUsd = spentUsd > 0 && fraction >= MIN_PACE_FRACTION ? spentUsd / fraction : undefined;
  return {
    budget,
    window,
    spentUsd,
    complete: spend.complete,
    pct: budget.limitUsd > 0 ? (spentUsd / budget.limitUsd) * 100 : 0,
    remainingUsd: Math.max(0, budget.limitUsd - spentUsd),
    state,
    ...(projectedUsd !== undefined ? { projectedUsd } : {}),
    projectedToExceed: state !== "exceeded" && projectedUsd !== undefined && projectedUsd >= budget.limitUsd,
  };
}

/** A per-run cap in the framework's terms: `costLimit` and `warningRatio` (a 0-1 fraction). */
export interface RunCap {
  readonly costLimit: number;
  readonly warningRatio: number;
}

/**
 * The per-run cap for a run of `target`: the smallest `run` budget that applies, or undefined.
 * The framework enforces it (`.withBudget({ costLimit, warningRatio })`); a run that is free (local)
 * is left uncapped, because its cost is $0 and the cap could never fire.
 */
export function perRunCapOf(budgets: readonly Budget[], target: RunTarget): RunCap | undefined {
  if (isFreeProvider(target.provider)) return undefined;
  let cap: RunCap | undefined;
  for (const b of budgets) {
    if (b.period !== "run" || !budgetApplies(b, target)) continue;
    if (cap === undefined || b.limitUsd < cap.costLimit) cap = { costLimit: b.limitUsd, warningRatio: b.warnPct / 100 };
  }
  return cap;
}

/** A budget body from the API, checked. */
export interface BudgetInput {
  readonly scope: BudgetScope;
  readonly scopeId: string | null;
  readonly period: BudgetPeriod;
  readonly limitUsd: number;
  readonly warnPct: number;
  readonly enabled: boolean;
}

/** Why a body is not a budget, or the checked budget. A scope id outside `global` is required. */
export function validateBudgetInput(raw: {
  readonly scope?: unknown;
  readonly scopeId?: unknown;
  readonly period?: unknown;
  readonly limitUsd?: unknown;
  readonly warnPct?: unknown;
  readonly enabled?: unknown;
}): { readonly ok: true; readonly value: BudgetInput } | { readonly ok: false; readonly error: string } {
  const scope = BUDGET_SCOPES.find((s) => s === raw.scope);
  if (!scope) return { ok: false, error: `scope must be one of ${BUDGET_SCOPES.join(", ")}` };
  const period = BUDGET_PERIODS.find((p) => p === raw.period);
  if (!period) return { ok: false, error: `period must be one of ${BUDGET_PERIODS.join(", ")}` };
  const limit = raw.limitUsd;
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) return { ok: false, error: "limitUsd must be a number above 0" };
  if (limit > MAX_LIMIT_USD) return { ok: false, error: `limitUsd must be at most ${MAX_LIMIT_USD.toLocaleString("en-US")}` };
  const warn = raw.warnPct === undefined ? DEFAULT_WARN_PCT : raw.warnPct;
  if (typeof warn !== "number" || !Number.isInteger(warn) || warn < 1 || warn > 99) return { ok: false, error: "warnPct must be a whole number from 1 to 99" };
  const id = typeof raw.scopeId === "string" ? raw.scopeId.trim() : "";
  if (scope !== "global" && id === "") return { ok: false, error: `scopeId is required for scope ${scope}` };
  if (scope === "model" && !id.includes("/")) return { ok: false, error: "a model scopeId reads provider/model" };
  return {
    ok: true,
    value: {
      scope,
      scopeId: scope === "global" ? null : id,
      period,
      limitUsd: limit,
      warnPct: warn,
      enabled: raw.enabled === false ? false : true,
    },
  };
}

/** `$1.50`, `$0.0042`: USD for messages (small amounts keep significant digits). */
export function usdText(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(3).replace(/0$/, "")}`;
  return `$${usd.toFixed(4)}`;
}

/** Plain name of a budget: "Daily budget for all runs", "Per-run cap for agent X". */
export function budgetLabel(b: Pick<Budget, "scope" | "scopeId" | "period">, agentName?: string): string {
  const per = b.period === "run" ? "Per-run cap" : b.period === "day" ? "Daily budget" : "Monthly budget";
  if (b.scope === "global") return `${per} for all runs`;
  if (b.scope === "agent") return `${per} for ${agentName ?? b.scopeId ?? "an agent"}`;
  return `${per} for ${b.scopeId ?? "a model"}`;
}

/**
 * Spend budgets view model (Costs page, top bar badge, run header chip, blocked-start dialog): the wire
 * types of `GET /api/budgets` (server `api/budgets.ts`, rules in `services/budget-evaluator.ts`), the
 * form draft and its checks, and every sentence the budget surfaces say. Pure; components draw what
 * this returns and the server does all the arithmetic and the enforcing.
 */
import { CORTEX_SERVER_URL } from "$lib/constants.js";

export type BudgetScope = "global" | "agent" | "model";
export type BudgetPeriod = "run" | "day" | "month";
export type BudgetState = "ok" | "warn" | "exceeded";

/** Measured status of a day or month budget (server `BudgetView.status`). */
export interface BudgetStatusView {
  readonly spentUsd: number;
  readonly complete: boolean;
  readonly pct: number;
  readonly remainingUsd: number;
  readonly state: BudgetState;
  readonly windowKey: string;
  /** Epoch ms the window ends (UTC midnight, or the first of next month). */
  readonly resetsAt: number;
  readonly projectedUsd?: number;
  readonly projectedToExceed: boolean;
}

/** One budget as the API returns it. `status` is absent for a per-run cap (the framework checks it before each model call; a run can end up to one call over the cap). */
export interface BudgetView {
  readonly id: string;
  readonly scope: BudgetScope;
  readonly scopeId: string | null;
  readonly period: BudgetPeriod;
  readonly limitUsd: number;
  readonly warnPct: number;
  readonly enabled: boolean;
  readonly label: string;
  readonly status?: BudgetStatusView;
}

export type BudgetEventKind = "warn" | "exceeded" | "stopped" | "blocked" | "overridden";

/** One alert-history row. */
export interface BudgetEvent {
  readonly id: number;
  readonly budgetId: string | null;
  readonly kind: BudgetEventKind;
  readonly windowKey: string;
  readonly runId: string | null;
  readonly at: number;
  readonly spentUsd: number;
  readonly limitUsd: number;
  readonly message: string;
}

export interface BudgetsResponse {
  readonly budgets: readonly BudgetView[];
  readonly events: readonly BudgetEvent[];
  readonly maxBudgets: number;
  readonly generatedAt: number;
}

/** A refused start (HTTP 402 body `blocked`). */
export interface BudgetBlock {
  readonly message: string;
  readonly overrideToken: string;
  readonly budgets: readonly { readonly id: string; readonly label: string; readonly period: "day" | "month"; readonly spentUsd: number; readonly limitUsd: number; readonly resetsAt: number }[];
}

/** Request header the override token travels in (server `BUDGET_OVERRIDE_HEADER`). */
export const BUDGET_OVERRIDE_HEADER = "x-cortex-budget-override";
/** Live message type of a new alert on the desk channel (server `BUDGET_ALERT_TYPE`). */
export const BUDGET_ALERT_TYPE = "CortexBudgetAlert";
/** Warn threshold a new budget starts with (server `DEFAULT_WARN_PCT`). */
export const DEFAULT_WARN_PCT = 80;

type FetchFn = typeof fetch;

/** `$1.50`, `$0.0042`: small amounts keep their significant digits (server `usdText`). */
export function usdText(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(3).replace(/0$/, "")}`;
  return `$${usd.toFixed(4)}`;
}

// ── Wire ───────────────────────────────────────────────────────────────────

/** `GET /api/budgets`: every budget with its status, and the newest alerts. */
export async function fetchBudgets(fetchFn: FetchFn = fetch): Promise<BudgetsResponse> {
  const res = await fetchFn(`${CORTEX_SERVER_URL}/api/budgets`);
  if (!res.ok) throw new Error(`Could not load budgets (HTTP ${res.status})`);
  return (await res.json()) as BudgetsResponse;
}

/** `GET /api/budgets/events?runId=`: the budget records of one run (a budget stop). */
export async function fetchRunBudgetEvents(runId: string, fetchFn: FetchFn = fetch): Promise<readonly BudgetEvent[]> {
  const res = await fetchFn(`${CORTEX_SERVER_URL}/api/budgets/events?runId=${encodeURIComponent(runId)}`);
  if (!res.ok) return [];
  return ((await res.json()) as { events: BudgetEvent[] }).events;
}

export type SaveResult = { readonly ok: true; readonly budget: BudgetView } | { readonly ok: false; readonly error: string };

async function errorOf(res: Response): Promise<string> {
  try {
    const j = (await res.json()) as { error?: unknown };
    if (typeof j.error === "string") return j.error;
  } catch {
    /* not JSON */
  }
  return `HTTP ${res.status}`;
}

/** Create (no `id`) or change a budget. The server's message is the error. */
export async function saveBudget(draft: BudgetDraft, id?: string, fetchFn: FetchFn = fetch): Promise<SaveResult> {
  const res = await fetchFn(`${CORTEX_SERVER_URL}/api/budgets${id ? `/${encodeURIComponent(id)}` : ""}`, {
    method: id ? "PATCH" : "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(bodyOf(draft)),
  });
  if (!res.ok) return { ok: false, error: await errorOf(res) };
  return { ok: true, budget: (await res.json()) as BudgetView };
}

/** Delete a budget. */
export async function removeBudget(id: string, fetchFn: FetchFn = fetch): Promise<{ readonly ok: boolean; readonly error?: string }> {
  const res = await fetchFn(`${CORTEX_SERVER_URL}/api/budgets/${encodeURIComponent(id)}`, { method: "DELETE" });
  return res.ok ? { ok: true } : { ok: false, error: await errorOf(res) };
}

// ── Form ───────────────────────────────────────────────────────────────────

/** The form's fields; numbers stay text until sent. */
export interface BudgetDraft {
  scope: BudgetScope;
  scopeId: string;
  period: BudgetPeriod;
  limitUsd: string;
  warnPct: string;
  enabled: boolean;
}

/** A fresh form: a daily budget for every run. */
export function emptyDraft(): BudgetDraft {
  return { scope: "global", scopeId: "", period: "day", limitUsd: "", warnPct: String(DEFAULT_WARN_PCT), enabled: true };
}

/** The form for an existing budget. */
export function draftOf(b: BudgetView): BudgetDraft {
  return { scope: b.scope, scopeId: b.scopeId ?? "", period: b.period, limitUsd: String(b.limitUsd), warnPct: String(b.warnPct), enabled: b.enabled };
}

/** What is wrong with the form, or undefined. The server checks again and its message wins. */
export function draftProblem(d: BudgetDraft): string | undefined {
  const limit = Number(d.limitUsd);
  if (d.limitUsd.trim() === "" || !Number.isFinite(limit) || limit <= 0) return "Enter a limit above $0.";
  const warn = Number(d.warnPct);
  if (!Number.isInteger(warn) || warn < 1 || warn > 99) return "The warning threshold is a whole percent from 1 to 99.";
  if (d.scope === "agent" && d.scopeId.trim() === "") return "Pick the agent this budget covers.";
  if (d.scope === "model" && !d.scopeId.includes("/")) return "Name the model as provider/model, for example anthropic/claude-sonnet-4-6.";
  return undefined;
}

/** The request body for a checked form. */
export function bodyOf(d: BudgetDraft): { scope: BudgetScope; scopeId: string | null; period: BudgetPeriod; limitUsd: number; warnPct: number; enabled: boolean } {
  return {
    scope: d.scope,
    scopeId: d.scope === "global" ? null : d.scopeId.trim(),
    period: d.period,
    limitUsd: Number(d.limitUsd),
    warnPct: Number(d.warnPct),
    enabled: d.enabled,
  };
}

export const SCOPE_OPTIONS: readonly { readonly value: BudgetScope; readonly label: string }[] = [
  { value: "global", label: "All runs" },
  { value: "agent", label: "One agent" },
  { value: "model", label: "One model" },
];

export const PERIOD_OPTIONS: readonly { readonly value: BudgetPeriod; readonly label: string }[] = [
  { value: "run", label: "Per run (checked before each model call)" },
  { value: "day", label: "Per day (UTC)" },
  { value: "month", label: "Per month (UTC)" },
];

// ── Words ──────────────────────────────────────────────────────────────────

const WINDOW_WORD: Record<"day" | "month", string> = { day: "today", month: "this month" };

/** `$1.20 of $2.00 today · 60%`; a per-run cap reads `$0.05 per run`. */
export function statusText(b: BudgetView): string {
  if (b.period === "run" || !b.status) return `${usdText(b.limitUsd)} per run`;
  const s = b.status;
  const lower = s.complete ? "" : "at least ";
  return `${lower}${usdText(s.spentUsd)} of ${usdText(b.limitUsd)} ${WINDOW_WORD[b.period]} · ${Math.round(s.pct)}%`;
}

/** `Resets in 5h` / `Resets in 12d`: when the window ends, from `now`. */
export function resetText(resetsAt: number, now: number): string {
  const ms = Math.max(0, resetsAt - now);
  if (ms < 3_600_000) return "Resets within the hour";
  const hours = Math.ceil(ms / 3_600_000);
  if (hours < 48) return `Resets in ${hours}h`;
  return `Resets in ${Math.ceil(hours / 24)}d`;
}

/** The pace note under a bar, or undefined when there is nothing useful to say. */
export function paceText(b: BudgetView): string | undefined {
  const s = b.status;
  if (!s || s.state === "exceeded" || s.projectedUsd === undefined) return undefined;
  return s.projectedToExceed
    ? `At this pace: about ${usdText(s.projectedUsd)} by the end of the ${b.period}, over the limit.`
    : undefined;
}

/** Badge tone for a state. */
export function stateTone(state: BudgetState): "ok" | "warn" | "bad" {
  return state === "exceeded" ? "bad" : state === "warn" ? "warn" : "ok";
}

/** Short word for a state. */
export function stateWord(state: BudgetState): string {
  return state === "exceeded" ? "Limit reached" : state === "warn" ? "Near limit" : "On track";
}

/** The worst state across measured budgets (disabled ones do not count). */
export function worstState(budgets: readonly BudgetView[]): BudgetState {
  let worst: BudgetState = "ok";
  for (const b of budgets) {
    const s = b.enabled ? b.status?.state : undefined;
    if (s === "exceeded") return "exceeded";
    if (s === "warn") worst = "warn";
  }
  return worst;
}

/** The persistent banner (Costs page) and top-bar badge text, or undefined when all budgets are fine. */
export function bannerOf(budgets: readonly BudgetView[]): { readonly tone: "warn" | "bad"; readonly text: string; readonly short: string } | undefined {
  const hit = budgets.filter((b) => b.enabled && b.status && b.status.state !== "ok");
  if (hit.length === 0) return undefined;
  const over = hit.filter((b) => b.status?.state === "exceeded");
  const list = (xs: readonly BudgetView[]) => xs.map((b) => b.label).join(", ");
  if (over.length > 0) {
    return {
      tone: "bad",
      text: `${list(over)} ${over.length === 1 ? "has" : "have"} reached its limit. New runs and chat turns that spend money are blocked until it resets; you can override once from the blocked-start dialog.`,
      short: over.length === 1 ? "Budget limit reached" : `${over.length} budget limits reached`,
    };
  }
  return { tone: "warn", text: `${list(hit)} ${hit.length === 1 ? "is" : "are"} near its limit.`, short: hit.length === 1 ? "Budget near limit" : `${hit.length} budgets near limit` };
}

/** The Costs page, where budgets are listed and edited. */
export const COSTS_HREF = "/runs/costs";

/** Toast for one new alert (only `warn`, `exceeded` and `stopped` toast; blocked and overridden are history). */
export function alertToast(e: BudgetEvent): { readonly kind: "warning" | "error"; readonly title: string; readonly message: string; readonly href?: string } | undefined {
  if (e.kind === "warn") return { kind: "warning", title: "Budget near its limit", message: e.message };
  if (e.kind === "exceeded") return { kind: "error", title: "Budget limit reached", message: e.message };
  if (e.kind === "stopped") return { kind: "error", title: "A run was stopped by its budget", message: e.message, ...(e.runId ? { href: `/run/${e.runId}` } : {}) };
  return undefined;
}

/**
 * Which alerts are new since the last read, oldest first. The first read (`lastSeen` undefined) only
 * marks what is already there, so opening the app never replays old alerts as toasts.
 */
export function freshEvents(events: readonly BudgetEvent[], lastSeen: number | undefined): { readonly fresh: readonly BudgetEvent[]; readonly lastSeen: number } {
  const max = events.reduce((m, e) => Math.max(m, e.id), lastSeen ?? 0);
  if (lastSeen === undefined) return { fresh: [], lastSeen: max };
  return { fresh: events.filter((e) => e.id > lastSeen).sort((a, b) => a.id - b.id), lastSeen: max };
}

/** The run header chip for a run a budget stopped: `Stopped by budget: $0.01 cap`. */
export function stoppedChip(events: readonly BudgetEvent[]): { readonly text: string; readonly title: string } | undefined {
  const e = events.find((x) => x.kind === "stopped");
  if (!e) return undefined;
  const text = e.limitUsd > 0 ? `Stopped by budget: ${usdText(e.limitUsd)} cap` : "Stopped by budget";
  return { text, title: e.message };
}

/** Title and body of the blocked-start confirmation. */
export function overrideRequest(block: BudgetBlock): { readonly title: string; readonly message: string; readonly confirmLabel: string; readonly cancelLabel: string } {
  return {
    title: "Budget reached",
    message: `${block.message} Starting anyway is recorded and only this one start goes through.`,
    confirmLabel: "Override once",
    cancelLabel: "Do not start",
  };
}

/** The 402 `blocked` body of a response, if it is one. */
export function blockOfBody(body: unknown): BudgetBlock | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const b = (body as { blocked?: unknown }).blocked;
  if (b === null || typeof b !== "object") return undefined;
  const r = b as Partial<BudgetBlock>;
  return typeof r.message === "string" && typeof r.overrideToken === "string" && Array.isArray(r.budgets) ? (r as BudgetBlock) : undefined;
}

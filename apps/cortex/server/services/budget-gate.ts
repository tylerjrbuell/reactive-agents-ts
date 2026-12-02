/**
 * Budget enforcement points. Two, each in the place every start already passes through:
 *
 * - **Start check** ({@link checkRunStart}): before a desk run (`runner-service.start`, which rerun,
 *   fork and eval runs use too) or a chat turn begins, a `day` or `month` budget that is already used
 *   up blocks the start. The block is explicit and overridable: the refusal carries a single-use
 *   override token, and a start that presents it goes through once (and is recorded).
 * - **Per-run cap** ({@link withRunCap}): a `run` budget becomes the framework's own
 *   `.withBudget({ costLimit })` in `cortexAgentBuilder`, so a running run is stopped by the harness
 *   (arbitrator exit, `terminatedBy: "budget_exceeded"`), not by a Cortex poll. Chat, desk runs and
 *   gateway agents all get it because they all build through that one function.
 *
 * Free (local) providers are never blocked and never capped: they cost $0, and the framework
 * cannot price an unpriced call, so neither rule can fire on them honestly.
 *
 * The database is bound once at server start ({@link useBudgetDatabase}), the same pattern as
 * `global-variables.ts`: the builder funnel has no store handle. With none bound (a bare test, an
 * embedder) nothing is checked and nothing is capped.
 */
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import type { CortexDb } from "../db/toolset-queries.js";
import { CortexError } from "../errors.js";
import { insertBudgetEvent, listBudgets } from "../db/budget-queries.js";
import { budgetStatusesOf } from "./budget-alerts.js";
import {
  budgetLabel,
  isFreeProvider,
  perRunCapOf,
  usdText,
  type BudgetStatus,
  type RunTarget,
} from "./budget-evaluator.js";

let source: CortexDb | null = null;

/** Bind the database the gate reads budgets from (`null` unbinds). */
export function useBudgetDatabase(db: CortexDb | null): void {
  source = db;
}

/** How long an override token stays good. */
export const OVERRIDE_TTL_MS = 10 * 60_000;

/** A blocked start: which budgets are used up, why in words, and the token that lets this start through once. */
export interface BudgetBlock {
  readonly message: string;
  readonly overrideToken: string;
  readonly budgets: readonly {
    readonly id: string;
    readonly label: string;
    readonly period: "day" | "month";
    readonly spentUsd: number;
    readonly limitUsd: number;
    readonly resetsAt: number;
  }[];
}

/**
 * The refusal on the Effect error channel (`runner.start` fails with it): a `CortexError` that also
 * carries the structured block, so a route answers 402 with the budgets and the override token.
 */
export class BudgetBlockedError extends CortexError {
  readonly block: BudgetBlock;
  constructor(block: BudgetBlock) {
    super({ message: block.message });
    this.block = block;
  }
}

/** True for the refusal {@link launchGate} fails with (a `CortexError` carrying the structured `block`). */
export function isBudgetBlocked(e: unknown): e is BudgetBlockedError {
  return typeof e === "object" && e !== null && "block" in e && "_tag" in e && e._tag === "CortexError";
}

/**
 * The start check as an Effect step for `runner-service.start`: fails with {@link BudgetBlockedError}
 * when a used-up day or month budget blocks a run of this launch, and lets it through when it carries
 * a valid single-use override token.
 */
export function launchGate(
  params: { readonly model?: string; readonly budgetOverrideToken?: string },
  provider: string,
): Effect.Effect<void, BudgetBlockedError> {
  return Effect.suspend(() => {
    const block = checkRunStart({ provider, ...(params.model ? { model: params.model } : {}) }, params.budgetOverrideToken);
    return block ? Effect.fail(new BudgetBlockedError(block)) : Effect.void;
  });
}

/** Request header a client sends the override token in (set after the person confirms the override). */
export const BUDGET_OVERRIDE_HEADER = "x-cortex-budget-override";

/** HTTP body of a refused start (status 402): the message, and the block with its override token. */
export interface BudgetBlockedBody {
  readonly error: string;
  readonly blocked: BudgetBlock;
}

/**
 * Turn the start refusal into a value so a route can answer 402 with the block (an Effect run to a
 * promise wraps its failures, which loses the structured block). Other failures pass through.
 */
export const blockedAsValue = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A | { readonly budgetBlocked: BudgetBlockedBody }, E, R> =>
  effect.pipe(
    Effect.catchIf(
      (e): e is E & BudgetBlockedError => isBudgetBlocked(e),
      (e) => Effect.succeed({ budgetBlocked: { error: e.block.message, blocked: e.block } }),
    ),
  );

interface Grant {
  readonly ids: readonly string[];
  readonly expires: number;
}

/** Outstanding override tokens (single use, in memory: a restart revokes them). */
const grants = new Map<string, Grant>();

function issueToken(ids: readonly string[], now: number): string {
  for (const [t, g] of grants) if (g.expires <= now) grants.delete(t);
  const token = randomUUID();
  grants.set(token, { ids, expires: now + OVERRIDE_TTL_MS });
  return token;
}

/** Take a token if it is live and covers every blocking budget; a token is never reusable. */
function redeem(token: string | undefined, ids: readonly string[], now: number): boolean {
  if (!token) return false;
  const g = grants.get(token);
  if (!g) return false;
  grants.delete(token);
  return g.expires > now && ids.every((id) => g.ids.includes(id));
}

function blockOf(blocking: readonly BudgetStatus[], agentNames: (id: string) => string | undefined, now: number): BudgetBlock {
  const budgets = blocking.map((s) => {
    const b = s.budget;
    return {
      id: b.id,
      label: budgetLabel(b, b.scopeId ? agentNames(b.scopeId) : undefined),
      period: b.period === "month" ? ("month" as const) : ("day" as const),
      spentUsd: s.spentUsd,
      limitUsd: b.limitUsd,
      resetsAt: s.window.end,
    };
  });
  const detail = budgets
    .map((x) => `${x.label}: ${usdText(x.spentUsd)} of ${usdText(x.limitUsd)} used ${x.period === "month" ? "this month" : "today"} (UTC), resets ${new Date(x.resetsAt).toISOString().slice(0, 16).replace("T", " ")} UTC`)
    .join("; ");
  return {
    message: `Blocked by budget. ${detail}. Raise or remove the budget, wait for it to reset, or override once.`,
    overrideToken: issueToken(blocking.map((s) => s.budget.id), now),
    budgets,
  };
}

/**
 * Decide whether a run or chat turn of `target` may start now. `undefined` means go; a
 * {@link BudgetBlock} means refuse (HTTP 402 with the block as the body). A valid `overrideToken`
 * for the same budgets lets it through and records the override.
 */
export function checkRunStart(target: RunTarget, overrideToken?: string, now: number = Date.now()): BudgetBlock | undefined {
  const db = source;
  if (!db || isFreeProvider(target.provider)) return undefined;
  const blocking = budgetStatusesOf(db, now, target).filter((s) => s.state === "exceeded");
  if (blocking.length === 0) return undefined;
  const ids = blocking.map((s) => s.budget.id);
  if (redeem(overrideToken, ids, now)) {
    for (const s of blocking) {
      insertBudgetEvent(db, { budgetId: s.budget.id, kind: "overridden", windowKey: s.window.key, spentUsd: s.spentUsd, limitUsd: s.budget.limitUsd, message: `Started once past ${budgetLabel(s.budget)} (${usdText(s.spentUsd)} of ${usdText(s.budget.limitUsd)}).` }, now);
    }
    return undefined;
  }
  const names = (id: string) => (db.prepare("SELECT name FROM cortex_agents WHERE agent_id = ?").get(id) as { name: string } | null)?.name;
  const block = blockOf(blocking, names, now);
  for (const s of blocking) {
    insertBudgetEvent(db, { budgetId: s.budget.id, kind: "blocked", windowKey: s.window.key, spentUsd: s.spentUsd, limitUsd: s.budget.limitUsd, message: `A start was blocked by ${budgetLabel(s.budget)}.` }, now);
  }
  return block;
}

/** The build params {@link withRunCap} reads (`BuildCortexAgentParams` satisfies it). */
export interface CapParams {
  readonly agentId?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly budget?: { readonly tokenLimit?: number; readonly costLimit?: number; readonly warningRatio?: number };
}

/**
 * Params for a build with the per-run cap applied: the smaller of the config's own `costLimit` and the
 * smallest `run` budget that covers this agent and model. Everything else is left alone; with no
 * database bound, no budget, or a free provider the params come back unchanged.
 */
export function withRunCap<P extends CapParams>(params: P): P {
  const db = source;
  if (!db) return params;
  const cap = perRunCapOf(listBudgets(db), params);
  if (cap === undefined) return params;
  const own = params.budget?.costLimit;
  // The config's own tighter limit stays as it is (and keeps its own warning ratio).
  if (typeof own === "number" && own > 0 && own <= cap.costLimit) return params;
  return { ...params, budget: { ...params.budget, costLimit: cap.costLimit, warningRatio: cap.warningRatio } };
}

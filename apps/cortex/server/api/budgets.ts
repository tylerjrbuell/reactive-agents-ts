/**
 * Spend budget routes (`services/budget-evaluator.ts` rules, `services/budget-gate.ts` enforcement).
 *
 * - `GET /api/budgets`: every budget with its label and, for `day` / `month` budgets, the measured
 *   status (spent, percent, state, reset time, pace), plus the newest alert history.
 * - `POST /api/budgets`, `PATCH /api/budgets/:id`, `DELETE /api/budgets/:id`: create, change, remove.
 *   One budget per scope, scope id and period; at most {@link MAX_BUDGETS}.
 * - `GET /api/budgets/events?runId=&sinceId=`: alert history (newest first, at most 100).
 *
 * A refused start answers HTTP 402 with the block (`BudgetBlock`) from the route that tried to start.
 */
import { randomUUID } from "node:crypto";
import { Elysia, t } from "elysia";
import type { CortexDb as Database } from "../db/toolset-queries.js";
import {
  agentNameOf,
  budgetExists,
  countBudgets,
  deleteBudget,
  getBudget,
  insertBudget,
  listBudgetEvents,
  listBudgets,
  updateBudget,
} from "../db/budget-queries.js";
import { allBudgetStatuses, evaluateAlerts } from "../services/budget-alerts.js";
import { emitResourceChanged } from "../services/resource-events.js";
import { budgetLabel, MAX_BUDGETS, validateBudgetInput, type Budget, type BudgetStatus } from "../services/budget-evaluator.js";

const EVENT_PAGE = 100;

/** A budget as the API returns it: the row, its name in words and (windowed budgets) the measurement. */
export interface BudgetView extends Budget {
  readonly label: string;
  readonly status?: {
    readonly spentUsd: number;
    readonly complete: boolean;
    readonly pct: number;
    readonly remainingUsd: number;
    readonly state: BudgetStatus["state"];
    readonly windowKey: string;
    readonly resetsAt: number;
    readonly projectedUsd?: number;
    readonly projectedToExceed: boolean;
  };
}

function viewsOf(db: Database, now: number): BudgetView[] {
  const statuses = new Map(allBudgetStatuses(db, now).map((s) => [s.budget.id, s]));
  return listBudgets(db).map((b) => {
    const s = statuses.get(b.id);
    return {
      ...b,
      label: budgetLabel(b, b.scope === "agent" && b.scopeId ? agentNameOf(db, b.scopeId) : undefined),
      ...(s
        ? {
            status: {
              spentUsd: s.spentUsd,
              complete: s.complete,
              pct: s.pct,
              remainingUsd: s.remainingUsd,
              state: s.state,
              windowKey: s.window.key,
              resetsAt: s.window.end,
              ...(s.projectedUsd !== undefined ? { projectedUsd: s.projectedUsd } : {}),
              projectedToExceed: s.projectedToExceed,
            },
          }
        : {}),
    };
  });
}

const BudgetBody = t.Object({
  scope: t.String(),
  scopeId: t.Optional(t.Union([t.String(), t.Null()])),
  period: t.String(),
  limitUsd: t.Number(),
  warnPct: t.Optional(t.Number()),
  enabled: t.Optional(t.Boolean()),
});

export const budgetsRouter = (db: Database) =>
  new Elysia({ prefix: "/api/budgets" })
    .get("/", () => {
      const now = Date.now();
      // Record any crossing before answering, so the history and the status agree.
      evaluateAlerts(db, now);
      return { budgets: viewsOf(db, now), events: listBudgetEvents(db, { limit: 20 }), maxBudgets: MAX_BUDGETS, generatedAt: now };
    })
    .get(
      "/events",
      ({ query }) => {
        const since = typeof query.sinceId === "string" ? Number.parseInt(query.sinceId, 10) : Number.NaN;
        return {
          events: listBudgetEvents(db, {
            limit: EVENT_PAGE,
            ...(typeof query.runId === "string" && query.runId ? { runId: query.runId } : {}),
            ...(Number.isFinite(since) ? { sinceId: since } : {}),
          }),
        };
      },
      { query: t.Object({ runId: t.Optional(t.String()), sinceId: t.Optional(t.String()) }) },
    )
    .post(
      "/",
      ({ body, set }) => {
        const checked = validateBudgetInput(body);
        if (!checked.ok) {
          set.status = 400;
          return { error: checked.error };
        }
        if (countBudgets(db) >= MAX_BUDGETS) {
          set.status = 409;
          return { error: `At most ${MAX_BUDGETS} budgets. Remove one first.` };
        }
        if (budgetExists(db, checked.value)) {
          set.status = 409;
          return { error: "A budget with this scope and period already exists: edit it instead." };
        }
        const row = insertBudget(db, `bud-${randomUUID().slice(0, 8)}`, checked.value, Date.now());
        evaluateAlerts(db, Date.now());
        emitResourceChanged("budgets", "created", row.id);
        return viewsOf(db, Date.now()).find((v) => v.id === row.id) ?? row;
      },
      { body: BudgetBody },
    )
    .patch(
      "/:id",
      ({ params, body, set }) => {
        const current = getBudget(db, params.id);
        if (!current) {
          set.status = 404;
          return { error: "Budget not found" };
        }
        const checked = validateBudgetInput({ ...current, ...body });
        if (!checked.ok) {
          set.status = 400;
          return { error: checked.error };
        }
        if (budgetExists(db, checked.value, params.id)) {
          set.status = 409;
          return { error: "A budget with this scope and period already exists." };
        }
        updateBudget(db, params.id, checked.value, Date.now());
        evaluateAlerts(db, Date.now());
        emitResourceChanged("budgets", "updated", params.id);
        return viewsOf(db, Date.now()).find((v) => v.id === params.id) ?? current;
      },
      { body: t.Partial(BudgetBody) },
    )
    .delete("/:id", ({ params, set }) => {
      if (!deleteBudget(db, params.id)) {
        set.status = 404;
        return { error: "Budget not found" };
      }
      emitResourceChanged("budgets", "deleted", params.id);
      return { ok: true as const };
    });

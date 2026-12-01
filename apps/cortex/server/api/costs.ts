/**
 * Cost attribution routes (`services/cost-rollup.ts`). Read only; the data is local.
 *
 * - `GET /api/costs/rollup?days=&agentId=`: tokens and USD over the window by
 *   purpose, model, agent and day, with totals. `days` defaults to 30 (at most
 *   365). One request reads at most {@link MAX_ROLLUP_RUNS} runs (newest first);
 *   `sample.capped` says older runs were left out. Retention keeps the 50 most
 *   recent runs per agent, so older spend is not in the database.
 * - `GET /api/runs/:runId/cost-breakdown`: one run by purpose and model.
 */
import { Elysia } from "elysia";
import type { CortexDb as Database } from "../db/toolset-queries.js";
import { getCostEvents, getCostRun, getCostRuns } from "../db/cost-queries.js";
import { rollupOf, runCostBreakdownOf } from "../services/cost-rollup.js";

export const DEFAULT_ROLLUP_DAYS = 30;
export const MAX_ROLLUP_DAYS = 365;
/** Most runs one rollup request reads. */
export const MAX_ROLLUP_RUNS = 2000;

const DAY_MS = 86_400_000;

/** Agent id to display name, from `cortex_agents`. */
function agentNames(db: Database): Map<string, string> {
  const rows = db.prepare("SELECT agent_id AS id, name FROM cortex_agents").all() as { id: string; name: string }[];
  return new Map(rows.map((r) => [r.id, r.name]));
}

export const costsRouter = (db: Database) =>
  new Elysia()
    .get("/api/costs/rollup", ({ query }) => {
      const asked = typeof query.days === "string" ? Number.parseInt(query.days, 10) : Number.NaN;
      const days = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_ROLLUP_DAYS) : DEFAULT_ROLLUP_DAYS;
      const agentId = typeof query.agentId === "string" && query.agentId.trim() ? query.agentId.trim() : undefined;
      const now = Date.now();
      // One extra row tells whether the cap cut the window.
      const read = getCostRuns(db, now - days * DAY_MS, MAX_ROLLUP_RUNS + 1, agentId);
      const capped = read.length > MAX_ROLLUP_RUNS;
      const runs = capped ? read.slice(0, MAX_ROLLUP_RUNS) : read;
      return rollupOf({
        runs,
        events: getCostEvents(db, runs),
        days,
        ...(agentId ? { agentId } : {}),
        limit: MAX_ROLLUP_RUNS,
        capped,
        agentNames: agentNames(db),
        now,
      });
    })
    .get("/api/runs/:runId/cost-breakdown", ({ params, set }) => {
      const run = getCostRun(db, params.runId);
      if (!run) {
        set.status = 404;
        return { error: "run not found" };
      }
      return runCostBreakdownOf(run, getCostEvents(db, [run]));
    });

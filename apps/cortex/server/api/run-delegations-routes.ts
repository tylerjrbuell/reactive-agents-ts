/**
 * `GET /api/runs/:runId/delegations`: governed fleet delegation legs projected
 * for a parent run (`services/fleet-team.ts`), powering the nested Delegation
 * Tree inside Cortex's unified right-side Inspector drawer.
 */
import { Elysia } from "elysia";
import { listRunDelegations, type FleetTeamDb } from "../services/fleet-team.js";

/** Create the `/api/runs/:runId/delegations` Elysia router. */
export const runDelegationsRouter = (db: FleetTeamDb) =>
  new Elysia({ prefix: "/api/runs" }).get("/:runId/delegations", ({ params }) =>
    listRunDelegations(db, params.runId),
  );

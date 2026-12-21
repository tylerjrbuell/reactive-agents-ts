/**
 * HTTP routes for Cortex Reflexes (`/api/reflexes`).
 *
 * Delegates 100% to the shared `createStimulusRouter` and `services/triggers.ts`
 * Effect-TS service so `/api/reflexes` and `/api/triggers` stay in sync as one
 * single source of truth with zero duplicated logic.
 */
import type { AutonomicsDb } from "../services/autonomics.js";
import type { BotInboxOptions } from "../services/bot-inbox.js";
import { createStimulusRouter, type TriggersRouterIngressOptions } from "./triggers.js";

/** Create the `/api/reflexes` Elysia router. */
export const reflexesRouter = (
  db: AutonomicsDb,
  inboxOpts: BotInboxOptions = {},
  ingressOpts: TriggersRouterIngressOptions = {},
) => createStimulusRouter("/api/reflexes", db, inboxOpts, ingressOpts);

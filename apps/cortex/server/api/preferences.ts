/**
 * /api/preferences — single canonical server-backed store for non-secret Cortex
 * preferences (Appearance, Defaults, Notifications, Storage, Developer, Voice UX).
 *
 * Delegates directly to `services/preferences.ts` (the exact same Effect-TS
 * service & `Effect.Schema` validation used by `update_cortex_preference`).
 */
import { Elysia } from "elysia";
import { Effect, Either } from "effect";
import type { CortexDb } from "../db/toolset-queries.js";
import {
  DEFAULT_CORTEX_PREFERENCES,
  PREFERENCE_KEYS,
  getPreferences,
  hasStoredPreferences,
  patchPreferences,
  resetPreferences,
  validatePreferencesPatch,
} from "../services/preferences.js";
import { emitResourceChanged } from "../services/resource-events.js";

/** Build the `/api/preferences` Elysia router over the shared SQLite DB. */
export function preferencesRouter(db: CortexDb) {
  return new Elysia({ prefix: "/api/preferences" })
    .get("/", async () => {
      const preferences = await Effect.runPromise(getPreferences(db));
      return {
        preferences,
        defaults: DEFAULT_CORTEX_PREFERENCES,
        keys: PREFERENCE_KEYS,
        persisted: hasStoredPreferences(db),
      };
    })
    .patch("/", async ({ body, set }) => {
      const checked = validatePreferencesPatch(body);
      if (Either.isLeft(checked)) {
        set.status = 400;
        return { error: checked.left.message };
      }
      const updatedKeys = Object.keys(checked.right);
      const preferences = await Effect.runPromise(patchPreferences(db, checked.right));
      emitResourceChanged("settings", "preference", updatedKeys[0]);
      return { preferences, updatedKeys };
    })
    .post("/reset", async () => {
      const preferences = await Effect.runPromise(resetPreferences(db));
      emitResourceChanged("settings", "reset");
      return { preferences };
    });
}

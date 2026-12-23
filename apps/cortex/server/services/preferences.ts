/**
 * Single canonical non-secret Cortex preferences store & Effect-TS service.
 *
 * Shared by:
 * - `GET/PATCH /api/preferences` (`api/preferences.ts`)
 * - UI `settings.ts` store (live sync + localStorage fallback)
 * - Chat `cortex-settings` tools (`get_cortex_settings_summary`, `update_cortex_preference`)
 *
 * Security invariant: secret keys, API keys, tokens, cookies, headers, and credentials
 * are rejected fail-closed and NEVER stored or returned here.
 */
import { Context, Data, Effect, Either, Layer, Schema } from "effect";
import type { CortexDb } from "../db/toolset-queries.js";
import { ToolPostureSchema } from "./tool-posture.js";

const BCP47_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/;

/** Schema for non-secret Cortex preferences across Appearance, Defaults, Notifications, Storage, Developer, and Voice. */
export const CortexPreferencesSchema = Schema.Struct({
  // Appearance
  theme: Schema.Literal("system", "dark", "light"),
  motion: Schema.Literal("system", "reduce"),
  // Defaults
  defaultProvider: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(64)),
  defaultModel: Schema.String.pipe(Schema.maxLength(256)),
  defaultToolPosture: ToolPostureSchema,
  ollamaEndpoint: Schema.String.pipe(Schema.maxLength(2048)),
  /** Fast/decision local Ollama model used by Answer-for-me judgment fallback; empty = none. */
  fastOllamaModel: Schema.String.pipe(Schema.maxLength(256)),
  /** Command the harness runs at the exit gate after workspace edits (`verify-command.ts`); empty = none. */
  verifyCommand: Schema.String.pipe(Schema.maxLength(500)),
  // Notifications
  notificationLevel: Schema.Literal("all", "completions", "failures", "none"),
  notificationsEnabled: Schema.Boolean,
  // Storage
  runRetentionDays: Schema.Number.pipe(Schema.int(), Schema.between(1, 90)),
  // Developer
  debugMode: Schema.Boolean,
  tooltipsEnabled: Schema.Boolean,
  // First-run UX (non-secret onboarding & release-notes gating)
  seenOnboarding: Schema.Boolean,
  lastSeenVersion: Schema.NullOr(Schema.String.pipe(Schema.maxLength(64))),
  // Voice (non-secret browser/UX toggles; server endpoint API keys stay in ProviderKeyStore)
  voiceLanguage: Schema.String.pipe(
    Schema.filter((s) => s === "" || BCP47_RE.test(s), {
      message: () => "voiceLanguage must be empty or a valid BCP-47 tag (e.g. en-US)",
    }),
  ),
  voiceMicMode: Schema.Literal("toggle", "push-to-talk"),
  voiceAutoSend: Schema.Boolean,
  voiceSilenceMs: Schema.Number.pipe(Schema.int(), Schema.between(500, 10_000)),
  voiceRate: Schema.Number.pipe(Schema.finite(), Schema.between(0.5, 2)),
  voiceBrowserVoice: Schema.String.pipe(Schema.maxLength(200)),
  voiceAutoSpeak: Schema.Boolean,
  voiceBargeIn: Schema.Boolean,
});

/** Full validated Cortex preferences object. */
export type CortexPreferences = Schema.Schema.Type<typeof CortexPreferencesSchema>;

/** Valid non-secret preference key union. */
export type CortexPreferenceKey = keyof CortexPreferences;

/** Partial patch schema — exact same field validators as {@link CortexPreferencesSchema}. */
export const CortexPreferencesPatchSchema = Schema.partial(CortexPreferencesSchema);

/** Partial update object for Cortex preferences. */
export type CortexPreferencesPatch = Schema.Schema.Type<typeof CortexPreferencesPatchSchema>;

/** Canonical defaults — single source of truth for server, API, UI, and Chat tools. */
export const DEFAULT_CORTEX_PREFERENCES: CortexPreferences = {
  theme: "dark",
  motion: "system",
  defaultProvider: "anthropic",
  defaultModel: "",
  defaultToolPosture: "auto",
  ollamaEndpoint: "",
  fastOllamaModel: "",
  verifyCommand: "",
  notificationLevel: "completions",
  notificationsEnabled: false,
  runRetentionDays: 30,
  debugMode: false,
  tooltipsEnabled: true,
  seenOnboarding: false,
  lastSeenVersion: null,
  voiceLanguage: "",
  voiceMicMode: "toggle",
  voiceAutoSend: false,
  voiceSilenceMs: 1500,
  voiceRate: 1,
  voiceBrowserVoice: "",
  voiceAutoSpeak: true,
  voiceBargeIn: true,
};

/** Ordered list of all allowed non-secret preference keys. */
export const PREFERENCE_KEYS = Object.keys(DEFAULT_CORTEX_PREFERENCES) as readonly CortexPreferenceKey[];

const PREFERENCE_KEY_SET: ReadonlySet<string> = new Set(PREFERENCE_KEYS);

const BOOLEAN_KEYS: ReadonlySet<CortexPreferenceKey> = new Set([
  "notificationsEnabled",
  "debugMode",
  "tooltipsEnabled",
  "seenOnboarding",
  "voiceAutoSend",
  "voiceAutoSpeak",
  "voiceBargeIn",
]);

const NULLABLE_STRING_KEYS: ReadonlySet<CortexPreferenceKey> = new Set([
  "lastSeenVersion",
]);

const NUMBER_KEYS: ReadonlySet<CortexPreferenceKey> = new Set([
  "runRetentionDays",
  "voiceSilenceMs",
  "voiceRate",
]);

const SECRET_KEY_RE =
  /(api[_-]?key|secret|token|password|passwd|cookie|auth|credential|header|private[_-]?key)/i;

/** Tagged validation error for preference reads/writes. */
export class PreferenceValidationError extends Data.TaggedError("PreferenceValidationError")<{
  readonly message: string;
  readonly key?: string | undefined;
}> {}

/** Effect service tag for the shared Cortex preferences store. */
export class CortexPreferencesService extends Context.Tag("CortexPreferencesService")<
  CortexPreferencesService,
  {
    readonly get: () => Effect.Effect<CortexPreferences>;
    readonly patch: (
      input: unknown,
    ) => Effect.Effect<{ readonly preferences: CortexPreferences; readonly updatedKeys: readonly CortexPreferenceKey[] }, PreferenceValidationError>;
    readonly reset: () => Effect.Effect<CortexPreferences>;
  }
>() {}

const decodeFull = Schema.decodeUnknownEither(CortexPreferencesSchema);
const decodePatch = Schema.decodeUnknownEither(CortexPreferencesPatchSchema);

function firstIssueMessage(err: unknown): string {
  if (typeof err === "object" && err !== null && "message" in err) {
    return String((err as { readonly message?: unknown }).message);
  }
  return "invalid preference value";
}

/** Whether a candidate key looks like a secret/credential key. */
export function isSecretPreferenceKey(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}

/** Validate a raw patch object: rejects secret keys, unknown keys, and schema violations. */
export function validatePreferencesPatch(
  raw: unknown,
): Either.Either<Partial<CortexPreferences>, PreferenceValidationError> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return Either.left(new PreferenceValidationError({ message: "preferences patch must be a JSON object." }));
  }
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (isSecretPreferenceKey(key)) {
      return Either.left(
        new PreferenceValidationError({
          key,
          message: `secret or credential key "${key}" cannot be stored in preferences.`,
        }),
      );
    }
    if (!PREFERENCE_KEY_SET.has(key)) {
      return Either.left(
        new PreferenceValidationError({
          key,
          message: `unknown preference key "${key}". Allowed keys: ${PREFERENCE_KEYS.join(", ")}.`,
        }),
      );
    }
  }
  const decoded = decodePatch(obj);
  if (Either.isLeft(decoded)) {
    return Either.left(new PreferenceValidationError({ message: firstIssueMessage(decoded.left) }));
  }
  const out: Partial<CortexPreferences> = {};
  for (const key of keys as CortexPreferenceKey[]) {
    const val = (decoded.right as Record<string, unknown>)[key];
    if (val !== undefined) {
      (out as Record<string, unknown>)[key] = val;
    }
  }
  return Either.right(out);
}

/**
 * Parse a flat `(key, valueString)` pair (used by `update_cortex_preference`)
 * into a strictly typed, schema-validated preference entry.
 */
export function parsePreferenceEntry(
  key: string,
  rawValue: string,
):
  | { readonly ok: true; readonly key: CortexPreferenceKey; readonly value: string | number | boolean | null }
  | { readonly ok: false; readonly error: string } {
  const trimmedKey = key.trim();
  if (isSecretPreferenceKey(trimmedKey)) {
    return { ok: false, error: `secret or credential key "${trimmedKey}" cannot be stored in preferences.` };
  }
  if (!PREFERENCE_KEY_SET.has(trimmedKey)) {
    return {
      ok: false,
      error: `unknown preference key "${trimmedKey}". Allowed keys: ${PREFERENCE_KEYS.join(", ")}.`,
    };
  }
  const typedKey = trimmedKey as CortexPreferenceKey;
  let parsed: string | number | boolean | null;
  if (BOOLEAN_KEYS.has(typedKey)) {
    const lower = rawValue.trim().toLowerCase();
    if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") parsed = true;
    else if (lower === "false" || lower === "0" || lower === "no" || lower === "off") parsed = false;
    else return { ok: false, error: `preference "${typedKey}" expects a boolean ("true" or "false").` };
  } else if (NUMBER_KEYS.has(typedKey)) {
    const num = Number(rawValue.trim());
    if (!Number.isFinite(num)) {
      return { ok: false, error: `preference "${typedKey}" expects a finite number.` };
    }
    parsed = num;
  } else if (NULLABLE_STRING_KEYS.has(typedKey)) {
    const trimmed = rawValue.trim();
    parsed = trimmed === "" || trimmed.toLowerCase() === "null" ? null : trimmed;
  } else {
    parsed = rawValue.trim();
  }

  const checked = validatePreferencesPatch({ [typedKey]: parsed });
  if (Either.isLeft(checked)) {
    return { ok: false, error: checked.left.message };
  }
  return { ok: true, key: typedKey, value: parsed };
}

function readStoredRows(db: CortexDb): Record<string, unknown> {
  const rows = db
    .prepare("SELECT key, value_json FROM cortex_preferences")
    .all() as Array<{ key: string; value_json: string }>;
  const merged: Record<string, unknown> = { ...DEFAULT_CORTEX_PREFERENCES };
  for (const row of rows) {
    if (!PREFERENCE_KEY_SET.has(row.key) || isSecretPreferenceKey(row.key)) continue;
    try {
      const value: unknown = JSON.parse(row.value_json);
      const single = validatePreferencesPatch({ [row.key]: value });
      if (Either.isRight(single)) {
        merged[row.key] = value;
      }
    } catch {
      // Ignore corrupt row and keep canonical default.
    }
  }
  return merged;
}

/** Read all non-secret preferences merged cleanly with canonical defaults. */
export function getPreferences(db: CortexDb): Effect.Effect<CortexPreferences> {
  return Effect.sync(() => {
    const candidate = readStoredRows(db);
    const decoded = decodeFull(candidate);
    return Either.isRight(decoded) ? decoded.right : { ...DEFAULT_CORTEX_PREFERENCES };
  });
}

/** Validate and persist a partial preferences patch in SQLite, returning the full updated preferences. */
export function patchPreferences(
  db: CortexDb,
  rawPatch: unknown,
): Effect.Effect<CortexPreferences, PreferenceValidationError> {
  return Effect.gen(function* () {
    const checked = validatePreferencesPatch(rawPatch);
    if (Either.isLeft(checked)) {
      return yield* Effect.fail(checked.left);
    }
    const patch = checked.right;
    const entries = Object.entries(patch) as Array<[CortexPreferenceKey, unknown]>;
    if (entries.length > 0) {
      const now = Date.now();
      const stmt = db.prepare(
        `INSERT INTO cortex_preferences (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      );
      const tx = db.transaction((items: Array<[CortexPreferenceKey, unknown]>) => {
        for (const [k, v] of items) {
          stmt.run(k, JSON.stringify(v), now);
        }
      });
      tx(entries);
    }
    return yield* getPreferences(db);
  });
}

/** Clear all stored preferences back to canonical defaults. */
export function resetPreferences(db: CortexDb): Effect.Effect<CortexPreferences> {
  return Effect.sync(() => {
    db.prepare("DELETE FROM cortex_preferences").run();
    return { ...DEFAULT_CORTEX_PREFERENCES };
  });
}

/** Return whether any preference row is currently persisted in SQLite. */
export function hasStoredPreferences(db: CortexDb): boolean {
  const row = db.prepare("SELECT COUNT(*) AS n FROM cortex_preferences").get() as { n: number } | null;
  return (row?.n ?? 0) > 0;
}

/** Build an Effect Layer providing {@link CortexPreferencesService} backed by SQLite. */
export function makeCortexPreferencesLayer(db: CortexDb): Layer.Layer<CortexPreferencesService> {
  return Layer.succeed(CortexPreferencesService, {
    get: () => getPreferences(db),
    patch: (input) =>
      Effect.gen(function* () {
        const checked = validatePreferencesPatch(input);
        if (Either.isLeft(checked)) return yield* Effect.fail(checked.left);
        const updatedKeys = Object.keys(checked.right) as CortexPreferenceKey[];
        const preferences = yield* patchPreferences(db, checked.right);
        return { preferences, updatedKeys };
      }),
    reset: () => resetPreferences(db),
  });
}

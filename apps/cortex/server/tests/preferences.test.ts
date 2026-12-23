import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { Elysia } from "elysia";
import { applySchema } from "../db/schema.js";
import {
  DEFAULT_CORTEX_PREFERENCES,
  PREFERENCE_KEYS,
  getPreferences,
  parsePreferenceEntry,
  patchPreferences,
  resetPreferences,
} from "../services/preferences.js";
import { preferencesRouter } from "../api/preferences.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

describe("cortex preferences service & API", () => {
  it("returns defaults when no rows are stored", async () => {
    const db = makeDb();
    const prefs = await Effect.runPromise(getPreferences(db));
    expect(prefs).toEqual(DEFAULT_CORTEX_PREFERENCES);
    expect(prefs.theme).toBe("dark");
    expect(prefs.motion).toBe("system");
    expect(prefs.defaultProvider).toBe("anthropic");
    expect(prefs.notificationLevel).toBe("completions");
    expect(prefs.runRetentionDays).toBe(30);
    expect(prefs.tooltipsEnabled).toBe(true);
    expect(prefs.seenOnboarding).toBe(false);
    expect(prefs.lastSeenVersion).toBeNull();
    expect(prefs.fastOllamaModel).toBe("");
    expect(PREFERENCE_KEYS).toContain("theme");
    expect(PREFERENCE_KEYS).toContain("fastOllamaModel");
    expect(PREFERENCE_KEYS).toContain("voiceRate");
    expect(PREFERENCE_KEYS).toContain("seenOnboarding");
    expect(PREFERENCE_KEYS).toContain("lastSeenVersion");
  });

  it("patches and persists non-secret preferences across reads", async () => {
    const db = makeDb();
    const updated = await Effect.runPromise(
      patchPreferences(db, {
        theme: "light",
        motion: "reduce",
        defaultProvider: "ollama",
        defaultModel: "qwen3:4b",
        fastOllamaModel: "nimble:latest",
        notificationLevel: "failures",
        notificationsEnabled: true,
        runRetentionDays: 14,
        debugMode: true,
        tooltipsEnabled: false,
        voiceRate: 1.25,
        voiceMicMode: "push-to-talk",
        seenOnboarding: true,
        lastSeenVersion: "0.22.0",
      }),
    );
    expect(updated.theme).toBe("light");
    expect(updated.motion).toBe("reduce");
    expect(updated.defaultProvider).toBe("ollama");
    expect(updated.defaultModel).toBe("qwen3:4b");
    expect(updated.fastOllamaModel).toBe("nimble:latest");
    expect(updated.notificationLevel).toBe("failures");
    expect(updated.notificationsEnabled).toBe(true);
    expect(updated.runRetentionDays).toBe(14);
    expect(updated.debugMode).toBe(true);
    expect(updated.tooltipsEnabled).toBe(false);
    expect(updated.voiceRate).toBe(1.25);
    expect(updated.voiceMicMode).toBe("push-to-talk");
    expect(updated.seenOnboarding).toBe(true);
    expect(updated.lastSeenVersion).toBe("0.22.0");

    const reloaded = await Effect.runPromise(getPreferences(db));
    expect(reloaded).toEqual(updated);

    const reset = await Effect.runPromise(resetPreferences(db));
    expect(reset).toEqual(DEFAULT_CORTEX_PREFERENCES);
  });

  it("rejects secret keys, unknown keys, and invalid values", async () => {
    const db = makeDb();

    const secretErr = await Effect.runPromise(
      Effect.flip(patchPreferences(db, { openaiApiKey: "sk-canary-123" } as Record<string, unknown>)),
    );
    expect(secretErr._tag).toBe("PreferenceValidationError");
    expect(secretErr.message.toLowerCase()).toContain("secret");

    const unknownErr = await Effect.runPromise(
      Effect.flip(patchPreferences(db, { unknownSetting: "x" } as Record<string, unknown>)),
    );
    expect(unknownErr._tag).toBe("PreferenceValidationError");

    const badTheme = await Effect.runPromise(
      Effect.flip(patchPreferences(db, { theme: "purple" } as Record<string, unknown>)),
    );
    expect(badTheme._tag).toBe("PreferenceValidationError");

    const badRetention = await Effect.runPromise(
      Effect.flip(patchPreferences(db, { runRetentionDays: 365 })),
    );
    expect(badRetention._tag).toBe("PreferenceValidationError");

    const badBool = parsePreferenceEntry("debugMode", "maybe");
    expect(badBool.ok).toBe(false);

    const goodBool = parsePreferenceEntry("debugMode", "true");
    expect(goodBool).toEqual({ ok: true, key: "debugMode", value: true });

    const goodNum = parsePreferenceEntry("runRetentionDays", "45");
    expect(goodNum).toEqual({ ok: true, key: "runRetentionDays", value: 45 });

    const goodOnboarding = parsePreferenceEntry("seenOnboarding", "true");
    expect(goodOnboarding).toEqual({ ok: true, key: "seenOnboarding", value: true });

    const goodVersion = parsePreferenceEntry("lastSeenVersion", "0.22.0");
    expect(goodVersion).toEqual({ ok: true, key: "lastSeenVersion", value: "0.22.0" });

    const clearVersion = parsePreferenceEntry("lastSeenVersion", "null");
    expect(clearVersion).toEqual({ ok: true, key: "lastSeenVersion", value: null });
  });

  it("serves GET/PATCH /api/preferences using the shared service", async () => {
    const db = makeDb();
    const app = new Elysia().use(preferencesRouter(db));

    const getRes = await app.handle(new Request("http://localhost/api/preferences"));
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as { preferences: typeof DEFAULT_CORTEX_PREFERENCES; keys: string[] };
    expect(getBody.preferences).toEqual(DEFAULT_CORTEX_PREFERENCES);
    expect(getBody.keys).toContain("theme");

    const patchRes = await app.handle(
      new Request("http://localhost/api/preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ theme: "light", defaultProvider: "ollama", runRetentionDays: 7 }),
      }),
    );
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { preferences: typeof DEFAULT_CORTEX_PREFERENCES; updatedKeys: string[] };
    expect(patchBody.preferences.theme).toBe("light");
    expect(patchBody.preferences.defaultProvider).toBe("ollama");
    expect(patchBody.preferences.runRetentionDays).toBe(7);
    expect(patchBody.updatedKeys).toEqual(["theme", "defaultProvider", "runRetentionDays"]);

    const badRes = await app.handle(
      new Request("http://localhost/api/preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: "sk-SECRET-CANARY" }),
      }),
    );
    expect(badRes.status).toBe(400);
    const badText = await badRes.text();
    expect(badText).not.toContain("sk-SECRET-CANARY");
  });
});

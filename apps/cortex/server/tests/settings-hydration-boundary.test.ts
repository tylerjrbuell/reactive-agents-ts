/**
 * Boundary test for first-load defaults: the REAL UI settings store reads the REAL
 * `/api/preferences` route (Elysia handler over a real preferences DB). Earlier tests handed a
 * prebuilt settings object to the seeders, so they never saw the cold store (boot `DEFAULTS`,
 * anthropic) that a hard-loaded /lab or /chat read while the first fetch was still in flight
 * (QA round 5, lane D).
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { Elysia } from "elysia";
import { applySchema } from "../db/schema.js";
import { patchPreferences } from "../services/preferences.js";
import { preferencesRouter } from "../api/preferences.js";
import { DEFAULTS, settings } from "../../ui/src/lib/stores/settings.js";
import { builderDefaults } from "../../ui/src/lib/lab-builder.js";

const realFetch = globalThis.fetch;
let preferencesRequests = 0;

beforeAll(async () => {
  const db = new Database(":memory:");
  applySchema(db);
  await Effect.runPromise(patchPreferences(db, { defaultProvider: "ollama", defaultModel: "qwen3:latest" }));
  const app = new Elysia().use(preferencesRouter(db));
  // The browser's fetch, answered by the real route: whatever origin the store was built with.
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (!url.pathname.startsWith("/api/preferences")) return realFetch(input, init);
    preferencesRequests += 1;
    return app.handle(new Request(`http://localhost${url.pathname}${url.search}`, init));
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  // The store is a process-wide singleton shared with the other suites in this run.
  settings.applyRemote({ defaultProvider: DEFAULTS.defaultProvider, defaultModel: DEFAULTS.defaultModel });
});

describe("first-load settings hydration (real store, real preferences route)", () => {
  it("the boot defaults are anthropic: what a seeder reads before hydration", () => {
    expect(DEFAULTS.defaultProvider).toBe("anthropic");
  });

  it("ready() resolves to the saved default provider and model, and fetches once", async () => {
    const saved = await settings.ready();
    expect(saved.defaultProvider).toBe("ollama");
    expect(saved.defaultModel).toBe("qwen3:latest");
    expect(await settings.ready()).toBe(saved);
    expect(preferencesRequests).toBe(1);
  });

  it("the Lab builder seed taken from ready() is the saved default, not anthropic", async () => {
    const builder = builderDefaults(await settings.ready());
    expect(builder.provider).toBe("ollama");
    expect(builder.model).toBe("qwen3:latest");
  });
});

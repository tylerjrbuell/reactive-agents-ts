/**
 * One defaults resolver for every entry path (`services/run-defaults.ts`).
 *
 * Settings are saved through the real `PATCH /api/preferences` route; each path then starts a run
 * through its real route with the scripted `test` provider and real ingest, and the stored
 * `AgentStarted` event (its `config` is `run-started.config`) must carry the saved provider, model
 * and tool posture. No model calls.
 *
 * RED-ON-CUT: drop the `runDefaults` argument at a route (chat `startChatSession`, `runsRouter`) or
 * the `savedRunDefaults` call in `autonomics.ts` / `chat-session-service.ts` and that path's case fails.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { Layer } from "effect";
import { applySchema, openDatabase } from "../db/schema.js";
import { preferencesRouter } from "../api/preferences.js";
import { runsRouter } from "../api/runs.js";
import { chatRouter } from "../api/chat.js";
import { autonomicsRouter } from "../api/autonomics.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexEventBridgeLive } from "../services/event-bridge.js";
import { CortexIngestService, CortexIngestServiceLive } from "../services/ingest-service.js";
import { makeCortexRunnerServiceLive } from "../services/runner-service.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { GatewayProcessManager } from "../services/gateway-process-manager.js";
import { DEFAULT_CORTEX_PREFERENCES } from "../services/preferences.js";
import { resolveRunDefaults, savedRunDefaults } from "../services/run-defaults.js";
import { rmDbFiles, rmTmpDirs, tmpDbPath, tmpDir } from "./helpers/tmp-db.js";

afterAll(() => rmTmpDirs());

const SAVED = { defaultProvider: "test", defaultModel: "test-model", defaultToolPosture: "edits-only" } as const;

const ingestLayerOf = (db: Database): Layer.Layer<CortexIngestService> =>
  CortexIngestServiceLive(db).pipe(Layer.provide(CortexEventBridgeLive)) as Layer.Layer<CortexIngestService>;

/** `run-started.config` of each stored `AgentStarted` event (oldest first). */
function startedConfigs(db: Database): Record<string, unknown>[] {
  const rows = db.prepare("SELECT payload FROM cortex_events WHERE type = 'AgentStarted' ORDER BY id").all() as { payload: string }[];
  return rows.map((r) => (JSON.parse(r.payload) as { config?: Record<string, unknown> }).config ?? {});
}

async function untilStarted(db: Database, ms = 15_000): Promise<Record<string, unknown>> {
  const end = Date.now() + ms;
  while (startedConfigs(db).length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return startedConfigs(db)[0] ?? {};
}

const json = (method: string, url: string, body: unknown): Request =>
  new Request(`http://localhost${url}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function savePreferences(db: Database): Promise<void> {
  const res = await new Elysia().use(preferencesRouter(db)).handle(json("PATCH", "/api/preferences", SAVED));
  expect(res.status).toBe(200);
}

/** What a started run recorded of the three defaulted fields. */
const recordedOf = (config: Record<string, unknown>): { provider: unknown; model: unknown; toolPosture: unknown } => {
  const builder = (config.builder ?? {}) as Record<string, unknown>;
  return { provider: config.provider ?? builder.provider, model: config.model ?? builder.model, toolPosture: builder.toolPosture };
};

describe("resolveRunDefaults", () => {
  it("layers explicit request > saved preferences > built-in", () => {
    expect(resolveRunDefaults(DEFAULT_CORTEX_PREFERENCES)).toEqual({ provider: "anthropic", toolPosture: "auto" });
    expect(resolveRunDefaults({ ...DEFAULT_CORTEX_PREFERENCES, ...SAVED })).toEqual({ provider: "test", model: "test-model", toolPosture: "edits-only" });
    expect(resolveRunDefaults({ ...DEFAULT_CORTEX_PREFERENCES, ...SAVED }, { provider: "ollama", model: "qwen3:4b", toolPosture: "explicit" })).toEqual({
      provider: "ollama",
      model: "qwen3:4b",
      toolPosture: "explicit",
    });
  });

  it("never pairs the saved model with another provider", () => {
    const prefs = { ...DEFAULT_CORTEX_PREFERENCES, ...SAVED };
    expect(resolveRunDefaults(prefs, { provider: "ollama" })).toEqual({ provider: "ollama", toolPosture: "edits-only" });
  });

  it("ignores an invalid posture and blank strings", () => {
    const prefs = { ...DEFAULT_CORTEX_PREFERENCES, ...SAVED };
    expect(resolveRunDefaults(prefs, { provider: " ", model: "", toolPosture: "yolo" })).toEqual({ provider: "test", model: "test-model", toolPosture: "edits-only" });
  });
});

describe("saved Settings reach every entry path", () => {
  it("chat session create: POST /api/chat/sessions {} starts from the saved provider, model and posture", async () => {
    const path = tmpDbPath("run-defaults-chat");
    const db = openDatabase(path);
    const svc = new ChatSessionService(db, { ingestLayer: ingestLayerOf(db) });
    try {
      await savePreferences(db);
      const app = new Elysia().use(
        chatRouter(svc, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, (request) => savedRunDefaults(db, request)),
      );
      const created = await app.handle(json("POST", "/api/chat/sessions", {}));
      expect(created.status).toBe(200);
      const { sessionId } = (await created.json()) as { sessionId: string };
      expect(svc.sessionConfig(sessionId)).toMatchObject({ provider: "test", model: "test-model", toolPosture: "edits-only" });
      await svc.chat(sessionId, "hi");
      expect(recordedOf(await untilStarted(db))).toMatchObject({ provider: "test", model: "test-model", toolPosture: "edits-only" });
    } finally {
      await svc.disposeAll();
      db.close();
      rmDbFiles(path);
    }
  });

  it("chat session create: POST /api/chat/sessions with terminalTools=true and omitted toolPosture inherits preferences.defaultToolPosture", async () => {
    const path = tmpDbPath("run-defaults-chat-terminal");
    const db = openDatabase(path);
    const svc = new ChatSessionService(db, { ingestLayer: ingestLayerOf(db) });
    try {
      await savePreferences(db);
      const app = new Elysia().use(
        chatRouter(svc, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, (request) => savedRunDefaults(db, request)),
      );
      const created = await app.handle(json("POST", "/api/chat/sessions", { terminalTools: true }));
      expect(created.status).toBe(200);
      const { sessionId } = (await created.json()) as { sessionId: string };
      expect(svc.sessionConfig(sessionId)).toMatchObject({
        provider: "test",
        model: "test-model",
        terminalTools: true,
        toolPosture: "edits-only",
      });
    } finally {
      await svc.disposeAll();
      db.close();
      rmDbFiles(path);
    }
  });

  const startRun = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const db = new Database(":memory:");
    applySchema(db);
    await savePreferences(db);
    const runnerLayer = makeCortexRunnerServiceLive({}).pipe(Layer.provide(Layer.merge(CortexStoreServiceLive(db), ingestLayerOf(db))));
    const app = new Elysia().use(
      runsRouter(CortexStoreServiceLive(db), runnerLayer, undefined, undefined, (request) => savedRunDefaults(db, request)),
    );
    const res = await app.handle(json("POST", "/api/runs", body));
    expect(res.status).toBe(200);
    return untilStarted(db);
  };

  it("Beacon start: a bare prompt runs with the saved provider, model and posture", async () => {
    expect(recordedOf(await startRun({ prompt: "hi" }))).toMatchObject({ provider: "test", model: "test-model", toolPosture: "edits-only" });
  });

  it("Lab run: a builder body that sets none of the three runs with the saved defaults", async () => {
    const lab = { prompt: "hi", strategy: "reactive", maxIterations: 3, temperature: 0.2 };
    expect(recordedOf(await startRun(lab))).toMatchObject({ provider: "test", model: "test-model", toolPosture: "edits-only" });
  });

  it("an explicit posture in the body beats the saved one", async () => {
    expect(recordedOf(await startRun({ prompt: "hi", toolPosture: "explicit" })).toolPosture).toBe("explicit");
  });

  it("Autonomic start: an autonomic created with no provider, model or posture fires with the saved defaults", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    await savePreferences(db);
    const base = tmpDir("run-defaults-autonomic-");
    const gateway = new GatewayProcessManager(db, ingestLayerOf(db));
    try {
      const app = autonomicsRouter(db, gateway, { runsBaseDir: base, home: base, env: {} });
      const created = await app.handle(
        json("POST", "/api/autonomics", { id: "defaults-bot", name: "Defaults bot", prompt: "hi", trigger: { mode: "manual" } }),
      );
      expect(created.status).toBe(201);
      const fired = await gateway.triggerNow("defaults-bot");
      expect("error" in fired).toBe(false);
      expect(recordedOf(await untilStarted(db))).toMatchObject({ provider: "test", model: "test-model", toolPosture: "edits-only" });
    } finally {
      gateway.destroy();
    }
  });
});

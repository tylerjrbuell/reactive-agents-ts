// Rerun and Fork of a desk run (`api/run-lineage-routes.ts`, `services/run-lineage.ts`):
//  - a Rerun repeats the origin's saved config as a NEW run, with only the named changes laid over it;
//  - a Fork restarts a NEW run from the origin's durable checkpoint (the framework's `agent.fork`);
//  - both record lineage (origin id, kind, iteration, non-secret changes) and the origin lists its children;
//  - nothing but those changes is ever stored in the lineage, and an old database migrates in place.
import { afterAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { Effect, Layer } from "effect";
import { applySchema } from "../db/schema.js";
import { getRunById, upsertRun } from "../db/queries.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexRunnerService, type LaunchParams } from "../services/runner-service.js";
import { runsRouter } from "../api/runs.js";
import { createCortexRuntime } from "../runtime.js";
import { continuationIdOf } from "../services/desk-continue.js";
import { defaultCortexConfig } from "../types.js";
import {
  applyRunChanges,
  lineageJsonOf,
  parseLineage,
  parseRunChanges,
  pickForkSource,
  type KnownChoices,
} from "../services/run-lineage.js";
import { rmDbFiles, rmTmpDirs, tmpDbPath, tmpDir } from "./helpers/tmp-db.js";

const KNOWN: KnownChoices = { providers: new Set(["test", "ollama"]), strategies: new Set(["reactive", "plan-execute-reflect"]) };
const dbPath = tmpDbPath("rerun-fork");
afterAll(() => {
  rmDbFiles(dbPath);
  rmTmpDirs();
});

describe("parseRunChanges", () => {
  it("accepts the four changes and treats blanks as 'keep'", () => {
    const r = parseRunChanges({ provider: "ollama", model: " qwen3 ", strategy: "reactive", maxIterations: 7 }, KNOWN);
    expect(r).toEqual({ ok: true, changes: { provider: "ollama", model: "qwen3", strategy: "reactive", maxIterations: 7 } });
    expect(parseRunChanges({ provider: "", model: "  " }, KNOWN)).toEqual({ ok: true, changes: {} });
    expect(parseRunChanges(undefined, KNOWN)).toEqual({ ok: true, changes: {} });
  });

  it("refuses an unknown provider or strategy, a bad cap, and any field it would otherwise ignore", () => {
    expect(parseRunChanges({ provider: "nope" }, KNOWN).ok).toBe(false);
    expect(parseRunChanges({ strategy: "nope" }, KNOWN).ok).toBe(false);
    expect(parseRunChanges({ maxIterations: 0 }, KNOWN).ok).toBe(false);
    expect(parseRunChanges({ maxIterations: 2.5 }, KNOWN).ok).toBe(false);
    expect(parseRunChanges({ maxIterations: 100000 }, KNOWN).ok).toBe(false);
    const stray = parseRunChanges({ apiKey: "sk-123", model: "m" }, KNOWN);
    expect(stray.ok).toBe(false);
    if (!stray.ok) expect(stray.error).toContain("apiKey");
    expect(parseRunChanges({ task: "x" }, KNOWN).ok).toBe(false);
  });

  it("takes an edited task only on a fork, recording that it was edited and not the text", () => {
    const r = parseRunChanges({ task: "do it differently", at: 2 }, KNOWN, { allowTask: true });
    expect(r).toEqual({ ok: true, changes: { instructionEdited: true }, task: "do it differently" });
  });
});

describe("applyRunChanges", () => {
  const origin: LaunchParams = { prompt: "p", provider: "ollama", model: "qwen3:8b", strategy: "reactive", maxIterations: 5, tools: ["web-search"] };
  it("lays only the named changes over the origin and leaves the rest and the origin object alone", () => {
    const next = applyRunChanges(origin, { model: "llama3", maxIterations: 9 });
    expect(next).toEqual({ ...origin, model: "llama3", maxIterations: 9 });
    expect(origin.model).toBe("qwen3:8b");
  });
  it("drops the origin's model when only the provider changes (it belonged to the old provider)", () => {
    const next = applyRunChanges(origin, { provider: "test" });
    expect(next.provider).toBe("test");
    expect(next.model).toBeUndefined();
    expect(applyRunChanges(origin, { provider: "test", model: "m" }).model).toBe("m");
  });
});

describe("continuationIdOf with the fork infix", () => {
  it("names a fork run only by `<durable id>-fork-<8hex>` of THIS origin, and not a continuation's id", () => {
    expect(continuationIdOf("d1", { taskId: "d1-fork-0a1b2c3d" }, "fork")).toBe("d1-fork-0a1b2c3d");
    expect(continuationIdOf("d1", { taskId: "d1-cont-0a1b2c3d" }, "fork")).toBeUndefined();
    expect(continuationIdOf("d1", { taskId: "d1-fork-0a1b2c3d" })).toBeUndefined();
    expect(continuationIdOf("d1", { taskId: "d2-fork-0a1b2c3d" }, "fork")).toBeUndefined();
  });
});

describe("lineage record", () => {
  it("round-trips, and keeps nothing but the origin, kind, iteration and the non-secret changes", () => {
    const json = lineageJsonOf({ kind: "fork", of: "run-1", atIteration: 3, changes: { model: "m", instructionEdited: true } });
    expect(json).not.toContain("run-1");
    expect(parseLineage("run-1", json)).toEqual({ kind: "fork", of: "run-1", atIteration: 3, changes: { model: "m", instructionEdited: true } });
    // A hand-edited blob cannot smuggle other keys into the summary.
    const smuggled = JSON.stringify({ kind: "rerun", changes: { model: "m", apiKey: "sk-1" }, apiKey: "sk-2" });
    expect(JSON.stringify(parseLineage("o", smuggled))).not.toContain("sk-");
    expect(parseLineage(null, json)).toBeUndefined();
    expect(parseLineage("o", "{not json")).toBeUndefined();
  });
});

describe("pickForkSource", () => {
  const rec = (o: Record<string, unknown>) => ({ agentId: "a", task: "t", status: "completed", configHash: "h", updatedAt: 0, ...o }) as never;
  it("is the run's own record for a fork or continuation, else the root record nearest its end", () => {
    const records = [rec({ runId: "r1", updatedAt: 100 }), rec({ runId: "r2", updatedAt: 900 }), rec({ runId: "r1-fork-aaaaaaaa", forkedFrom: "r1", updatedAt: 950 })];
    expect(pickForkSource(records, { runId: "r1-fork-aaaaaaaa", prompt: "t", endedAt: 1 })?.runId).toBe("r1-fork-aaaaaaaa");
    expect(pickForkSource(records, { runId: "cortex-id", prompt: "t", endedAt: 120 })?.runId).toBe("r1");
    expect(pickForkSource(records, { runId: "cortex-id", prompt: "t", endedAt: 880 })?.runId).toBe("r2");
    expect(pickForkSource([], { runId: "x", prompt: "t", endedAt: 0 })).toBeUndefined();
  });
});

describe("schema migration", () => {
  it("adds the lineage columns to a database that predates them, keeping its runs", () => {
    const db = new Database(":memory:");
    applySchema(db);
    upsertRun(db, "agent", "old-run");
    db.exec("DROP INDEX idx_cortex_runs_lineage_of");
    db.exec("ALTER TABLE cortex_runs DROP COLUMN lineage_of");
    db.exec("ALTER TABLE cortex_runs DROP COLUMN lineage_json");
    applySchema(db);
    const cols = (db.prepare("PRAGMA table_info(cortex_runs)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("lineage_of");
    expect(cols).toContain("lineage_json");
    const run = getRunById(db, "old-run");
    expect(run?.runId).toBe("old-run");
    expect(run?.lineage).toBeUndefined();
  });
});

/** A runner that records what start() got and files the row a real start files. */
function recordingRunner(db: Database, seen: { launch: LaunchParams | null }, next: string) {
  return Layer.succeed(CortexRunnerService, {
    resumeCrashed: () => Effect.succeed({ agentId: "a", runId: "r" }),
    start: (launch) => {
      seen.launch = launch;
      upsertRun(db, "new-agent", next, undefined, JSON.stringify(launch));
      return Effect.succeed({ agentId: "new-agent", runId: next });
    },
    pause: () => Effect.succeed("not-live" as const),
    resume: () => Effect.void,
    stop: () => Effect.succeed("not-live" as const),
    terminate: () => Effect.void,
    getActive: () => Effect.succeed(new Map()),
    listPendingApprovals: () => Effect.succeed([]),
    approveApproval: () => Effect.void,
    denyApproval: () => Effect.void,
    listPendingInteractions: () => Effect.succeed([]),
    respondToInteraction: () => Effect.succeed({ success: true, output: "" }),
  });
}

type Handler = { readonly handle: (request: Request) => Response | Promise<Response> };
const post = (app: Handler, path: string, body?: unknown) =>
  app.handle(new Request(`http://localhost${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));
const get = (app: Handler, path: string) => app.handle(new Request(`http://localhost${path}`));

describe("POST /api/runs/:runId/rerun", () => {
  const origin: LaunchParams = { prompt: "summarise {{secret.NOTES_KEY}} notes", provider: "ollama", model: "qwen3:8b", strategy: "reactive", maxIterations: 6 };
  const setup = (next = "run-2") => {
    const db = new Database(":memory:");
    applySchema(db);
    upsertRun(db, "agent-1", "run-1", undefined, JSON.stringify(origin));
    const seen: { launch: LaunchParams | null } = { launch: null };
    const app = new Elysia().use(runsRouter(CortexStoreServiceLive(db), recordingRunner(db, seen, next)));
    return { db, seen, app };
  };

  it("with no body repeats the saved config exactly and files a 'rerun of' lineage with no changes", async () => {
    const { db, seen, app } = setup();
    const res = await post(app, "/api/runs/run-1/rerun");
    expect(res.status).toBe(200);
    expect(seen.launch).toEqual(origin);
    expect(getRunById(db, "run-2")?.lineage).toEqual({ kind: "rerun", of: "run-1", changes: {} });
  });

  it("applies only the named changes, records them, and lists the new run under its origin", async () => {
    const { db, seen, app } = setup();
    const res = await post(app, "/api/runs/run-1/rerun", { provider: "test", model: "scripted", maxIterations: 3 });
    expect(res.status).toBe(200);
    expect(seen.launch).toEqual({ ...origin, provider: "test", model: "scripted", maxIterations: 3 });
    const lineage = (await (await get(app, "/api/runs/run-1/lineage")).json()) as { children: { runId: string; lineage: { kind: string; changes: Record<string, unknown> } }[] };
    expect(lineage.children.map((c) => c.runId)).toEqual(["run-2"]);
    expect(lineage.children[0]?.lineage).toMatchObject({ kind: "rerun", changes: { provider: "test", model: "scripted", maxIterations: 3 } });
    const child = (await (await get(app, "/api/runs/run-2")).json()) as { lineage?: { of: string } };
    expect(child.lineage?.of).toBe("run-1");
    // The origin is untouched and has no lineage of its own.
    expect(getRunById(db, "run-1")?.lineage).toBeUndefined();
  });

  it("never stores the config or a secret in the lineage (the {{secret.*}} placeholder stays unresolved in the snapshot)", async () => {
    const { db, app } = setup();
    await post(app, "/api/runs/run-1/rerun", { model: "scripted" });
    const row = db.prepare("SELECT lineage_of, lineage_json, launch_params_json FROM cortex_runs WHERE run_id = 'run-2'").get() as {
      lineage_of: string;
      lineage_json: string;
      launch_params_json: string;
    };
    expect(row.lineage_json).not.toContain("secret");
    expect(row.lineage_json).not.toContain("summarise");
    expect(JSON.parse(row.lineage_json)).toEqual({ kind: "rerun", changes: { model: "scripted" } });
    expect(row.launch_params_json).toContain("{{secret.NOTES_KEY}}");
  });

  it("refuses an unknown run (404), a run with no saved config (400, in words), a bad change (400) and a stray field (400)", async () => {
    const { db, app } = setup();
    expect((await post(app, "/api/runs/nope/rerun")).status).toBe(404);
    upsertRun(db, "agent-1", "bare");
    const bare = await post(app, "/api/runs/bare/rerun");
    expect(bare.status).toBe(400);
    expect(JSON.stringify(await bare.json())).toContain("no saved config");
    expect((await post(app, "/api/runs/run-1/rerun", { provider: "nope" })).status).toBe(400);
    const stray = await post(app, "/api/runs/run-1/rerun", { apiKey: "sk-1" });
    expect(stray.status).toBe(400);
    expect(JSON.stringify(await stray.json())).toContain("apiKey");
  });

  it("re-checks the workspace like a new run does", async () => {
    const { db, app } = setup();
    upsertRun(db, "agent-1", "gone-ws", undefined, JSON.stringify({ ...origin, workspace: "/definitely/not/here" }));
    const res = await post(app, "/api/runs/gone-ws/rerun");
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("does not exist");
  });

  it("refuses Code Action behind the approval gate with the same 409 a new run gets", async () => {
    const { db, app } = setup();
    upsertRun(db, "agent-1", "gated", undefined, JSON.stringify({ ...origin, strategy: "reactive", tools: ["file-write"] }));
    expect((await post(app, "/api/runs/gated/rerun")).status).toBe(200);
    // The change makes it a Code Action run that could call a gated tool: refused up front, as a new run is.
    const res = await post(app, "/api/runs/gated/rerun", { strategy: "code-action" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code?: string }).code).toBe("strategy-approval-conflict");
  });
});

describe("POST /api/runs/:runId/fork (the framework's checkpoint fork, a real run)", () => {
  const waitFor = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 300; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  it("restarts a new run from the origin's checkpoint with a changed model, records lineage, and leaves the origin alone", async () => {
    const durableDir = tmpDir("fork-durable");
    const runtime = createCortexRuntime({ ...defaultCortexConfig, dbPath });
    const runner = await Effect.runPromise(CortexRunnerService.pipe(Effect.provide(runtime.runnerLayer)));
    const app = new Elysia().use(runsRouter(runtime.storeLayer, runtime.runnerLayer));
    const status = (id: string) => (runtime.rawDb.prepare("SELECT status FROM cortex_runs WHERE run_id = ?").get(id) as { status: string } | null)?.status;

    const { runId: origin } = await Effect.runPromise(
      runner.start({
        provider: "test",
        prompt: "What is six times seven?",
        durableRuns: { enabled: true, dir: durableDir, checkpointEvery: 1 },
        testScenario: [{ text: "FINAL ANSWER: 42" }],
      }),
    );
    await waitFor(async () => status(origin) === "completed" && !(await Effect.runPromise(runner.getActive())).has(origin));
    const originEvents = (runtime.rawDb.prepare("SELECT COUNT(*) AS c FROM cortex_events WHERE run_id = ?").get(origin) as { c: number }).c;

    const points = (await (await get(app, `/api/runs/${origin}/lineage`)).json()) as { fork: { available: boolean; latestIteration?: number } };
    expect(points.fork.available).toBe(true);

    const res = await post(app, `/api/runs/${origin}/fork`, { at: 0, model: "forked-model", maxIterations: 4, task: "What is seven times six?" });
    const started = (await res.json()) as { runId?: string; lineage?: { kind: string; of: string; atIteration: number }; error?: string };
    expect(res.status, started.error).toBe(200);
    const child = started.runId!;
    expect(child).toMatch(/-fork-[0-9a-f]{8}$/);
    expect(started.lineage).toMatchObject({ kind: "fork", of: origin });
    await waitFor(async () => (status(child) === "completed" || status(child) === "failed") && !(await Effect.runPromise(runner.getActive())).has(child));

    const row = getRunById(runtime.rawDb, child);
    expect(row?.lineage).toMatchObject({ kind: "fork", of: origin, changes: { model: "forked-model", maxIterations: 4, instructionEdited: true } });
    expect(JSON.stringify(row?.lineage)).not.toContain("seven times six");
    expect(typeof row?.lineage?.atIteration).toBe("number");
    // The new run carries the CHANGED config and the edited instruction (so a rerun of the fork reproduces it); the origin is untouched.
    expect(row?.launchParams).toMatchObject({ model: "forked-model", maxIterations: 4, prompt: "What is seven times six?" });
    expect(getRunById(runtime.rawDb, origin)?.launchParams).toMatchObject({ prompt: "What is six times seven?" });
    expect((runtime.rawDb.prepare("SELECT COUNT(*) AS c FROM cortex_events WHERE run_id = ?").get(origin) as { c: number }).c).toBe(originEvents);
    expect(getRunById(runtime.rawDb, origin)?.lineage).toBeUndefined();

    const children = (await (await get(app, `/api/runs/${origin}/lineage`)).json()) as { children: { runId: string }[] };
    expect(children.children.map((c) => c.runId)).toContain(child);

    // A checkpoint earlier than any the run has, and a run that did not checkpoint, are refused in words.
    const none = await post(app, `/api/runs/${origin}/fork`, { at: -1 });
    expect(none.status).toBe(400);
    runtime.rawDb.close();
  }, 40_000);

  it("refuses a run that did not checkpoint, a missing `at` and an unknown run", async () => {
    const runtime = createCortexRuntime({ ...defaultCortexConfig, dbPath: tmpDbPath("fork-refused") });
    const runner = await Effect.runPromise(CortexRunnerService.pipe(Effect.provide(runtime.runnerLayer)));
    const app = new Elysia().use(runsRouter(runtime.storeLayer, runtime.runnerLayer));
    const { runId } = await Effect.runPromise(
      runner.start({ provider: "test", prompt: "hi", durableRuns: { enabled: false }, testScenario: [{ text: "FINAL ANSWER: hi" }] }),
    );
    await waitFor(
      async () =>
        (runtime.rawDb.prepare("SELECT status FROM cortex_runs WHERE run_id = ?").get(runId) as { status: string } | null)?.status === "completed" &&
        !(await Effect.runPromise(runner.getActive())).has(runId),
    );
    const noDurable = await post(app, `/api/runs/${runId}/fork`, { at: 0 });
    expect(noDurable.status).toBe(422);
    expect(JSON.stringify(await noDurable.json())).toContain("did not checkpoint");
    expect((await post(app, `/api/runs/${runId}/fork`, {})).status).toBe(400);
    expect((await post(app, "/api/runs/unknown/fork", { at: 0 })).status).toBe(404);
    runtime.rawDb.close();
  }, 30_000);
});

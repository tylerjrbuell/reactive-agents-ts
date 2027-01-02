// Run: bun run repo test apps/cortex/server/tests/desk-run-shell.test.ts
/**
 * A desk run (`POST /api/runs`, `CortexRunnerService.start`) gets what a chat turn and a gateway fire
 * get for the host shell: a run token in the shell env, revoked when the run ends, and the Settings
 * verify command at the exit gate. Scripted model (`provider: "test"`), zero tokens.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Effect, Layer, Ref } from "effect";
import { listDurableRuns, RunStoreLive, RunStoreService } from "@reactive-agents/runtime";
import type { ReactiveAgent } from "@reactive-agents/runtime";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent } from "../db/queries.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexIngestService } from "../services/ingest-service.js";
import { CortexRunnerService, makeCortexRunnerServiceLive, type LaunchParams } from "../services/runner-service.js";
import { createRunTokenService } from "../services/run-tokens.js";
import { patchPreferences } from "../services/preferences.js";
import { withDeskVerifyCommand } from "../services/desk-run-shell.js";
import { makeDeskDerived } from "../services/desk-continue.js";

let db: Database;
let ws: string;
beforeEach(() => {
  db = new Database(":memory:");
  applySchema(db);
  ws = mkdtempSync(join(tmpdir(), "cortex-desk-shell-"));
  writeFileSync(join(ws, "a.txt"), "hello");
});
afterEach(() => {
  db.close();
  rmSync(ws, { recursive: true, force: true });
});

const tokens = createRunTokenService({ onFact: () => undefined });
const credentials = { tokens, cortexUrl: () => "http://127.0.0.1:4321" };

/** Events the runner ingests, so a test can read how the run ended. */
const events: { readonly tag: string; readonly event: Record<string, unknown> }[] = [];

const runner = (withCredentials: boolean) => {
  const ingest = Layer.succeed(CortexIngestService, {
    handleEvent: (_agentId, _runId, msg) => {
      const event = (msg as { event?: Record<string, unknown> }).event;
      if (event) events.push({ tag: String(event._tag), event });
      return Effect.void;
    },
    getSubscriberCount: () => Effect.succeed(0),
  });
  return makeCortexRunnerServiceLive({ db, ...(withCredentials ? { credentials: () => credentials } : {}) }).pipe(
    Layer.provide(Layer.merge(CortexStoreServiceLive(db), ingest)),
  );
};

const base = (testScenario: TestTurn[]): LaunchParams => ({
  prompt: "go",
  provider: "test",
  tools: ["shell-execute"],
  terminalTools: true,
  terminalShellAdditionalCommands: "printenv",
  workspace: ws,
  testScenario,
});

/** Start a desk run and wait until the runner has torn it down. */
const startAndSettle = (layer: ReturnType<typeof runner>, params: LaunchParams) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* CortexRunnerService;
      const { runId } = yield* svc.start(params);
      const end = Date.now() + 15_000;
      while ((yield* svc.getActive()).has(String(runId)) && Date.now() < end) yield* Effect.sleep("25 millis");
      return String(runId);
    }).pipe(Effect.provide(layer)),
  );

describe("desk run shell token", () => {
  it("reaches the shell and is revoked once the run settles", async () => {
    events.length = 0;
    const minted = () => tokens.recent().filter((f) => f.kind === "token_minted").length;
    const before = minted();
    const runId = await startAndSettle(
      runner(true),
      base([
        { toolCall: { name: "shell-execute", args: { command: "printenv CORTEX_RUN_TOKEN CORTEX_URL > env.txt" } } },
        { text: "FINAL ANSWER: done." },
      ]),
    );
    expect(minted()).toBe(before + 1);
    const [token, url] = readFileSync(join(ws, "env.txt"), "utf8").trim().split("\n");
    expect(token).toMatch(/^cortex_run_/);
    expect(url).toBe("http://127.0.0.1:4321");
    expect(tokens.authenticate(token!)).toBeUndefined(); // revoked in the run's finally
    expect(runId.length).toBeGreaterThan(0);
  });

  it("is revoked when the run fails", async () => {
    const before = tokens.recent().filter((f) => f.kind === "token_minted").length;
    await startAndSettle(
      runner(true),
      base([
        { toolCall: { name: "shell-execute", args: { command: "printenv CORTEX_RUN_TOKEN > env.txt" } } },
        { error: "boom" } as unknown as TestTurn,
      ]),
    );
    const minted = tokens.recent().filter((f) => f.kind === "token_minted");
    expect(minted.length).toBe(before + 1);
    if (existsSync(join(ws, "env.txt"))) {
      expect(tokens.authenticate(readFileSync(join(ws, "env.txt"), "utf8").trim())).toBeUndefined();
    }
  });

  it("no credentials attached: the run still builds and the shell sees no token", async () => {
    await startAndSettle(
      runner(false),
      base([
        { toolCall: { name: "shell-execute", args: { command: "printenv > env.txt" } } },
        { text: "FINAL ANSWER: done." },
      ]),
    );
    expect(readFileSync(join(ws, "env.txt"), "utf8")).not.toContain("CORTEX_RUN_TOKEN");
  });

  it("desk continue and fork mint, inject, and revoke scoped run tokens", async () => {
    const durableDir = join(ws, "durable");
    const layer = runner(true);
    const parentId = await startAndSettle(
      layer,
      {
        ...base([{ text: "FINAL ANSWER: parent." }]),
        durableRuns: { enabled: true, dir: durableDir, checkpointEvery: 1 },
      },
    );
    const dbFile = join(durableDir, "runs.db");
    const [record] = await Effect.runPromise(listDurableRuns({ dbPath: dbFile }));
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* RunStoreService).setLoopStop(record!.runId, {
          reason: "loop_detected:repeat",
          toolsDone: [],
          unfinished: ["finish"],
          iteration: 1,
        });
      }).pipe(Effect.provide(RunStoreLive(dbFile))),
    );
    const parentRow = db
      .prepare("SELECT agent_id, started_at, launch_params_json FROM cortex_runs WHERE run_id = ?")
      .get(parentId) as { agent_id: string; started_at: number; launch_params_json: string };
    const parentLaunch = JSON.parse(parentRow.launch_params_json) as LaunchParams;

    // 1. Continue path mints, injects CORTEX_RUN_TOKEN + CORTEX_URL, and revokes on settle
    const mintedBeforeCont = tokens.recent().filter((f) => f.kind === "token_minted").length;
    await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* CortexRunnerService;
        const cont = yield* svc.resumeCrashed(
          {
            runId: parentId,
            agentId: parentRow.agent_id,
            name: null,
            startedAt: parentRow.started_at,
            durableRunId: record!.runId,
            checkpointIteration: 0,
            updatedAt: 0,
            launch: {
              ...parentLaunch,
              testScenario: [
                { toolCall: { name: "shell-execute", args: { command: "printenv CORTEX_RUN_TOKEN CORTEX_URL > env-cont.txt" } } },
                { text: "FINAL ANSWER: cont done." },
              ],
            },
          },
          { note: "continue with token" },
        );
        const end = Date.now() + 15_000;
        while ((yield* svc.getActive()).has(cont.runId) && Date.now() < end) yield* Effect.sleep("25 millis");
      }).pipe(Effect.provide(layer)),
    );
    expect(tokens.recent().filter((f) => f.kind === "token_minted").length).toBe(mintedBeforeCont + 1);
    const [contToken, contUrl] = readFileSync(join(ws, "env-cont.txt"), "utf8").trim().split("\n");
    expect(contToken).toMatch(/^cortex_run_/);
    expect(contUrl).toBe("http://127.0.0.1:4321");
    expect(tokens.authenticate(contToken!)).toBeUndefined();

    // 2. Fork path mints, injects CORTEX_RUN_TOKEN + CORTEX_URL, and revokes on settle
    const mintedBeforeFork = tokens.recent().filter((f) => f.kind === "token_minted").length;
    await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* CortexRunnerService;
        const forked = yield* svc.forkRun!(
          {
            runId: parentId,
            agentId: parentRow.agent_id,
            name: null,
            startedAt: parentRow.started_at,
            durableRunId: record!.runId,
            checkpointIteration: 0,
            updatedAt: 0,
            launch: {
              ...parentLaunch,
              testScenario: [
                { toolCall: { name: "shell-execute", args: { command: "printenv CORTEX_RUN_TOKEN CORTEX_URL > env-fork.txt" } } },
                { text: "FINAL ANSWER: fork done." },
              ],
            },
          },
          { at: 0, lineage: { kind: "fork", of: parentId, atIteration: 0, changes: {} } },
        );
        const end = Date.now() + 15_000;
        while ((yield* svc.getActive()).has(forked.runId) && Date.now() < end) yield* Effect.sleep("25 millis");
      }).pipe(Effect.provide(layer)),
    );
    expect(tokens.recent().filter((f) => f.kind === "token_minted").length).toBe(mintedBeforeFork + 1);
    const [forkToken, forkUrl] = readFileSync(join(ws, "env-fork.txt"), "utf8").trim().split("\n");
    expect(forkToken).toMatch(/^cortex_run_/);
    expect(forkUrl).toBe("http://127.0.0.1:4321");
    expect(tokens.authenticate(forkToken!)).toBeUndefined();

    // 3. Bot binding: the desk run and its continuations above are unbound. Continuing a run
    // stored under a Bot's agent id (a crashed gateway run) binds the token to that Bot.
    const botIds = () => tokens.recent().flatMap((f) => (f.kind === "token_minted" ? [f.botId] : []));
    expect(botIds().slice(-2)).toEqual([undefined, undefined]);
    createGatewayAgent(db, parentRow.agent_id, "Resumed Bot", JSON.stringify({ prompt: "x" }), null);
    await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* CortexRunnerService;
        const cont = yield* svc.resumeCrashed(
          {
            runId: parentId,
            agentId: parentRow.agent_id,
            name: null,
            startedAt: parentRow.started_at,
            durableRunId: record!.runId,
            checkpointIteration: 0,
            updatedAt: 0,
            launch: { ...parentLaunch, testScenario: [{ text: "FINAL ANSWER: bot cont." }] },
          },
          { note: "continue as bot" },
        );
        const end = Date.now() + 15_000;
        while ((yield* svc.getActive()).has(cont.runId) && Date.now() < end) yield* Effect.sleep("25 millis");
      }).pipe(Effect.provide(layer)),
    );
    expect(botIds().at(-1)).toBe(parentRow.agent_id);
  }, 30_000);

  it("makeDeskDerived revokes the shell lease if subscribe fails", async () => {
    const activeRef = await Effect.runPromise(Ref.make(new Map()));
    const calls: string[] = [];
    const fakeAgent = {
      agentId: "a1",
      subscribe: async () => {
        throw new Error("subscribe boom");
      },
      dispose: async () => {
        calls.push("dispose");
      },
    } as unknown as ReactiveAgent;

    const exit = await Effect.runPromiseExit(
      makeDeskDerived({
        store: {} as never,
        ingest: { handleEvent: () => Effect.void, getSubscriberCount: () => Effect.succeed(0) },
        activeRef,
        finalizeRun: () => Effect.void,
        createShellLease: () => ({
          env: { CORTEX_RUN_TOKEN: "tok", CORTEX_URL: "http://127.0.0.1:4321" },
          begin: () => calls.push("begin"),
          end: () => calls.push("end"),
        }),
        buildAgent: (_crashed, env) => {
          expect(env).toEqual({ CORTEX_RUN_TOKEN: "tok", CORTEX_URL: "http://127.0.0.1:4321" });
          return Effect.succeed(fakeAgent);
        },
      })(
        {
          runId: "p1",
          agentId: "a1",
          name: null,
          startedAt: 1,
          durableRunId: "p1",
          checkpointIteration: 0,
          updatedAt: 1,
          launch: { prompt: "x" },
        },
        { suffix: "cont", invoke: async () => ({ runId: "p1-cont-01234567" }), rowOpts: () => ({}), label: "test" },
      ),
    );
    expect(exit._tag).toBe("Failure");
    expect(calls).toContain("end");
    expect(calls).toContain("dispose");
    expect(calls).not.toContain("begin");
  });
});

describe("desk run verify command", () => {
  it("withDeskVerifyCommand fills the Settings value when the run has a shell and no own value", async () => {
    await Effect.runPromise(patchPreferences(db, { verifyCommand: "bun test" }));
    const o = { db };
    expect(withDeskVerifyCommand(o, { prompt: "x", terminalTools: true }).harness).toEqual({ verifyCommand: "bun test" });
    // A per-agent value wins; a tools-off run gets none; no db means no change.
    const own = { prompt: "x", terminalTools: true, harness: { verifyCommand: "tsc --noEmit" } };
    expect(withDeskVerifyCommand(o, own)).toBe(own);
    const noShell = { prompt: "x" };
    expect(withDeskVerifyCommand(o, noShell)).toBe(noShell);
    expect(withDeskVerifyCommand({}, { prompt: "x", terminalTools: true }).harness).toBeUndefined();
  });

  it("the exit gate runs it after a workspace edit: a failing command keeps the run from succeeding", async () => {
    const script: TestTurn[] = [
      { toolCall: { name: "shell-execute", args: { command: "touch made.txt" } } },
      { text: "FINAL ANSWER: done." },
    ];
    const outcome = async (verify: string) => {
      events.length = 0;
      await Effect.runPromise(patchPreferences(db, { verifyCommand: verify }));
      rmSync(join(ws, "made.txt"), { force: true });
      await startAndSettle(runner(false), base(script));
      return events.find((e) => e.tag === "AgentCompleted")?.event;
    };
    expect((await outcome("ls made.txt"))?.success).toBe(true);
    expect((await outcome("ls no-such-file.txt"))?.success).toBe(false);
  });

  it("the stored launch snapshot carries the Settings value (Rerun and a later continue see one config)", async () => {
    await Effect.runPromise(patchPreferences(db, { verifyCommand: "echo verified" }));
    const runId = await startAndSettle(runner(false), base([{ text: "FINAL ANSWER: done." }]));
    const row = db.prepare("SELECT launch_params_json AS j FROM cortex_runs WHERE run_id = ?").get(runId) as { j: string };
    expect(JSON.parse(row.j).harness).toEqual({ verifyCommand: "echo verified" });
  });
});

/**
 * A continued or forked desk run that pauses for a person can be answered like a fresh one.
 *
 * Continue and Fork treated a paused result as a finished run: nothing registered it, its agent was
 * disposed, no gate was listed, an answer came back `not-found`, and the run's row stayed
 * `awaiting-approval` for good. Every cell here drives the real runner and the shared registry on the
 * scripted `test` provider, and the same cells run for a fresh start, so the three paths stay alike.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { listDurableRuns, ReactiveAgent, RunStoreLive, RunStoreService } from "@reactive-agents/runtime";
import { createCortexRuntime } from "../runtime.js";
import { defaultCortexConfig } from "../types.js";
import type { CrashedRun } from "../services/crashed-runs.js";
import { durableApprovals } from "../services/durable-approvals.js";
import { findLoopStoppedRuns } from "../services/loop-stopped-runs.js";
import { RUN_RECEIPT_EVENT } from "../services/run-receipt.js";
import { CortexRunnerService, type LaunchParams } from "../services/runner-service.js";
import { rmDbFiles, rmTmpDirs, tmpDbPath, tmpDir } from "./helpers/tmp-db.js";

type Runner = typeof CortexRunnerService.Service;
type Scenario = NonNullable<LaunchParams["testScenario"]>;
type Kind = "start" | "continue" | "fork";

const dbPath = tmpDbPath("desk-continue-approval");
let runtime: ReturnType<typeof createCortexRuntime>;
let runner: Runner;
/** Agent ids in the order their agents were disposed. */
let disposed: string[] = [];
const dispose = ReactiveAgent.prototype.dispose;
let disposeSpy: ReturnType<typeof spyOn<ReactiveAgent, "dispose">>;

beforeAll(async () => {
  runtime = createCortexRuntime({ ...defaultCortexConfig, dbPath });
  runner = await Effect.runPromise(CortexRunnerService.pipe(Effect.provide(runtime.runnerLayer)));
});
afterAll(() => {
  runtime.rawDb.close();
  rmDbFiles(dbPath);
  rmTmpDirs();
});
beforeEach(() => {
  disposed = [];
  disposeSpy = spyOn(ReactiveAgent.prototype, "dispose").mockImplementation(function (this: ReactiveAgent) {
    disposed.push(this.agentId);
    return dispose.call(this);
  });
});
// The registry is shared by the whole process: a paused run left here would show up in other test files.
afterEach(async () => {
  const registered = durableApprovals.list().map((e) => e.durableRunId);
  const waiting = await durableApprovals.listPending();
  for (const id of registered) await durableApprovals.finalize(id);
  disposeSpy.mockRestore();
  expect({ registered, waiting }).toEqual({ registered: [], waiting: [] });
});

const until = async <T>(read: () => T | undefined | Promise<T | undefined>, what: string): Promise<T> => {
  for (let i = 0; i < 400; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const statusOf = (runId: string) =>
  (runtime.rawDb.prepare("SELECT status FROM cortex_runs WHERE run_id = ?").get(runId) as { status: string } | null)?.status;
const eventsOf = (runId: string, type: string) =>
  (runtime.rawDb.prepare("SELECT payload FROM cortex_events WHERE run_id = ? AND type = ?").all(runId, type) as { payload: string }[]).map(
    (r) => JSON.parse(r.payload) as Record<string, unknown>,
  );
const writesOf = (runId: string) => eventsOf(runId, "ToolCallCompleted").filter((e) => e.toolName === "file-write").length;
const receiptsOf = (runId: string) => eventsOf(runId, RUN_RECEIPT_EVENT).length;
const isActive = async (runId: string) => (await Effect.runPromise(runner.getActive())).has(runId);
const inactive = (runId: string) => until(async () => ((await isActive(runId)) ? undefined : true), `${runId} to leave the active list`);

/** One desk's workspace and durable store. */
const space = (tag: string) => {
  const ws = tmpDir(tag);
  const file = (name: string) => join(ws, `${name}.txt`);
  const write = (name: string): Scenario[number] => ({ toolCall: { name: "file-write", args: { path: file(name), content: name } } });
  const launch = (testScenario: Scenario): LaunchParams => ({
    provider: "test",
    prompt: "write the file",
    strategy: "reactive",
    maxIterations: 6,
    tools: ["file-write"],
    workspace: ws,
    durableRuns: { enabled: true, dir: join(ws, "durable") },
    approvalPolicy: { tools: ["file-write"], mode: "detach" },
    testScenario,
  });
  return { file, write, launch, store: join(ws, "durable", "runs.db") };
};
type Space = ReturnType<typeof space>;

const ask: Scenario[number] = {
  toolCall: { name: "request_user_input", args: { kind: "choice", prompt: "Which one?", schema: { options: ["red", "blue"] } } },
};

/** The durable record of a run that was started, by its agent. */
const recordOf = async (s: Space, agentId: string) => {
  const records = await Effect.runPromise(listDurableRuns({ dbPath: s.store }));
  const record = records.find((r) => r.agentId === agentId && r.continuedFrom === undefined && r.forkedFrom === undefined);
  if (!record) throw new Error(`no durable record of ${agentId}`);
  return record;
};
/** What a loop stop leaves on a run's record: a run Continue is offered for. */
const interrupt = (s: Space, durableRunId: string) =>
  Effect.runPromise(
    Effect.flatMap(RunStoreService, (store) =>
      store.setLoopStop(durableRunId, { reason: "loop_detected:repeat", toolsDone: [], unfinished: ["finish"], iteration: 1 }),
    ).pipe(Effect.provide(RunStoreLive(s.store))),
  );

/** Start a desk run and wait until it no longer runs (it ended, or it paused). */
const startRun = async (s: Space, scenario: Scenario) => {
  const started = await Effect.runPromise(runner.start(s.launch(scenario)));
  await inactive(started.runId);
  return started;
};
/** The stored run as the Continue and Fork routes hand it over; `scenario` scripts the derived run. */
const sourceOf = async (s: Space, run: { runId: string; agentId: string }, scenario: Scenario): Promise<CrashedRun> => ({
  ...run,
  name: null,
  startedAt: 0,
  durableRunId: (await recordOf(s, run.agentId)).runId,
  checkpointIteration: 0,
  updatedAt: 0,
  launch: s.launch(scenario),
});
const continueRun = (source: CrashedRun) => Effect.runPromise(runner.resumeCrashed(source, { note: "Go on." }));
const forkRun = (source: CrashedRun, at = 0) =>
  Effect.runPromise(runner.forkRun!(source, { at, lineage: { kind: "fork", of: source.runId, atIteration: at, changes: {} } }));

/** Start a run of `kind` on `scenario`; `durableRunId` is what its pause is answered by. */
const launchAs = async (kind: Kind, s: Space, scenario: Scenario) => {
  if (kind === "start") {
    const run = await startRun(s, scenario);
    return { ...run, durableRunId: (await recordOf(s, run.agentId)).runId, parent: undefined };
  }
  const parent = await startRun(s, [{ text: "Not finished." }]);
  await until(() => (statusOf(parent.runId) === "completed" ? true : undefined), "the parent to end");
  await until(() => (disposed.includes(parent.agentId) ? true : undefined), "the parent's agent to be disposed");
  disposed = []; // the derived run has the parent's agent id: count its agent only
  const source = await sourceOf(s, parent, scenario);
  if (kind === "continue") await interrupt(s, source.durableRunId);
  const child = await (kind === "continue" ? continueRun : forkRun)(source);
  await inactive(child.runId);
  return { ...child, durableRunId: child.runId, parent: parent.runId };
};

const gateOf = (durableRunId: string) =>
  until(async () => (await durableApprovals.listPending()).find((r) => r.runId === durableRunId), `the gate of ${durableRunId}`);
const questionsOf = async (durableRunId: string) =>
  (await Effect.runPromise(runner.listPendingInteractions())).filter((r) => r.runId === durableRunId);
const questionOf = (durableRunId: string) => until(async () => (await questionsOf(durableRunId))[0], `the question of ${durableRunId}`);

const approve = (id: string) => Effect.runPromise(runner.approveApproval(id as never));
const deny = (id: string) => Effect.runPromise(runner.denyApproval(id as never, "Not this one."));
const answer = async (id: string) => Effect.runPromise(runner.respondToInteraction(id as never, (await questionOf(id)).interactionId, "blue"));

/** The run is over: right status, its receipt filed under it alone, its agent disposed once, nobody can answer it any more. */
const expectEnded = async (run: Awaited<ReturnType<typeof launchAs>>, parentReceipts: number) => {
  await until(() => (statusOf(run.runId) === "completed" ? true : undefined), `${run.runId} to end (it is ${statusOf(run.runId)})`);
  await until(() => (receiptsOf(run.runId) > 0 ? true : undefined), "the receipt");
  await until(() => (disposed.includes(run.agentId) ? true : undefined), "agent dispose");
  expect(receiptsOf(run.runId)).toBe(1);
  if (run.parent !== undefined) expect(receiptsOf(run.parent)).toBe(parentReceipts);
  expect(disposed).toEqual([run.agentId]);
  expect(await durableApprovals.decide(run.durableRunId, "approved")).toMatchObject({ ok: false, code: "not-found" });
};

for (const kind of ["start", "continue", "fork"] as const) {
  describe(`a desk run that pauses for a person (${kind})`, () => {
    const paused = async (s: Space, scenario: Scenario, status: string) => {
      const run = await launchAs(kind, s, scenario);
      await until(() => (statusOf(run.runId) === status ? true : undefined), `${run.runId} to read ${status}`);
      expect(durableApprovals.list().map((e) => e.durableRunId)).toEqual([run.durableRunId]);
      expect(disposed).toEqual([]);
      expect(receiptsOf(run.runId)).toBe(0);
      return { run, parentReceipts: run.parent === undefined ? 0 : receiptsOf(run.parent) };
    };

    it("Approve runs the call once", async () => {
      const s = space(`approve-${kind}`);
      const { run, parentReceipts } = await paused(s, [s.write("a"), { text: "wrote it" }], "awaiting-approval");
      expect(await gateOf(run.durableRunId)).toMatchObject({ runId: run.durableRunId, agentId: run.agentId, toolName: "file-write" });
      expect(existsSync(s.file("a"))).toBe(false);
      await approve(run.durableRunId);
      await expectEnded(run, parentReceipts);
      expect(existsSync(s.file("a"))).toBe(true);
      expect(writesOf(run.runId)).toBe(1);
    }, 30_000);

    it("Deny does not run the call", async () => {
      const s = space(`deny-${kind}`);
      const { run, parentReceipts } = await paused(s, [s.write("a"), { text: "did not write it" }], "awaiting-approval");
      await deny(run.durableRunId);
      await expectEnded(run, parentReceipts);
      expect(existsSync(s.file("a"))).toBe(false);
    }, 30_000);

    it("a question takes its answer", async () => {
      const s = space(`question-${kind}`);
      const { run, parentReceipts } = await paused(s, [ask, { match: "blue", text: "You picked blue." }, { text: "no answer reached me" }], "awaiting-interaction");
      expect(await questionsOf(run.durableRunId)).toHaveLength(1);
      expect(await answer(run.durableRunId)).toMatchObject({ success: true, output: "You picked blue." });
      await expectEnded(run, parentReceipts);
    }, 30_000);

    // Two pauses in one run: `turns` are the gated call (or question) of each, `files` what was written at the end.
    const twice = [
      { name: "a gate, approved, then a gate", turns: ["a", "b"], answers: [approve, approve], files: ["a", "b"] },
      { name: "a gate, denied, then a gate", turns: ["a", "b"], answers: [deny, approve], files: ["b"] },
      { name: "a gate, approved, then a question", turns: ["a", "?"], answers: [approve, answer], files: ["a"] },
      { name: "a gate, denied, then a question", turns: ["a", "?"], answers: [deny, answer], files: [] },
      { name: "a question, then a gate", turns: ["?", "b"], answers: [answer, approve], files: ["b"] },
    ];
    for (const [i, { name, turns, answers, files }] of twice.entries()) {
      it(`stays answerable when it pauses again: ${name}`, async () => {
        const s = space(`again-${i}-${kind}`);
        const scenario = [...turns.map((t) => (t === "?" ? ask : s.write(t))), { text: "all done" }];
        const { run, parentReceipts } = await paused(s, scenario, turns[0] === "?" ? "awaiting-interaction" : "awaiting-approval");
        for (const [n, turn] of turns.entries()) {
          if (n > 0) await until(() => (durableApprovals.get(run.durableRunId) ? true : undefined), "re-pause registration");
          expect(durableApprovals.list().map((e) => e.durableRunId)).toEqual([run.durableRunId]);
          expect(disposed).toEqual([]);
          if (turn === "?") expect(await questionsOf(run.durableRunId)).toHaveLength(1);
          else expect((await gateOf(run.durableRunId)).args).toEqual({ path: s.file(turn), content: turn });
          await answers[n]!(run.durableRunId);
        }
        await expectEnded(run, parentReceipts);
        expect(["a", "b"].filter((f) => existsSync(s.file(f)))).toEqual(files);
      }, 30_000);
    }
  });
}

describe("the paused run a desk run comes from", () => {
  /**
   * A run paused at its gate; `child` scripts what is derived from it. It takes one step that needs nobody
   * first, so a Fork can restart from a checkpoint before the gate.
   */
  const pausedOrigin = async (s: Space, child: Scenario) => {
    const origin = await startRun(s, [{ toolCall: { name: "brief", args: {} } }, s.write("origin"), { text: "origin done" }]);
    const source = await sourceOf(s, origin, child);
    await gateOf(source.durableRunId);
    return { origin, source };
  };

  it("Continue drops it once the new run started: only the new run is listed and answered", async () => {
    const s = space("parent-dropped");
    const { source } = await pausedOrigin(s, [s.write("child"), { text: "child done" }]);
    // Simulate a paused run that was interrupted and is still registered when Continue starts.
    expect(durableApprovals.get(source.durableRunId)).toBeDefined();
    await interrupt(s, source.durableRunId);

    const child = await continueRun(source);
    await inactive(child.runId);
    const { gateId } = await gateOf(child.runId);
    expect(durableApprovals.list().map((e) => e.durableRunId)).toEqual([child.runId]);
    expect((await durableApprovals.listPending()).map((r) => r.runId)).toEqual([child.runId]);
    for (const gate of [undefined, gateId]) {
      expect(await durableApprovals.decide(source.durableRunId, "approved", undefined, gate)).toMatchObject({ ok: false, code: "not-found" });
    }
    expect(existsSync(s.file("child"))).toBe(false);
    await approve(child.runId);
    // The continued run first resumes the origin's paused gate, then hits its own `child` gate.
    await until(() => (durableApprovals.get(child.runId) ? true : undefined), "child gate registration");
    await approve(child.runId);
    await until(() => (statusOf(child.runId) === "completed" ? true : undefined), "the new run to end");
    expect(existsSync(s.file("child"))).toBe(true);
  }, 30_000);

  it("a Continue that is refused leaves it answerable", async () => {
    const s = space("parent-kept");
    const { source } = await pausedOrigin(s, [{ text: "never runs" }]);
    const refused = await Effect.runPromiseExit(runner.resumeCrashed({ ...source, launch: { ...source.launch, systemPrompt: "Another agent." } }));
    expect(refused._tag).toBe("Failure");
    expect(durableApprovals.list().map((e) => e.durableRunId)).toEqual([source.durableRunId]);
    await approve(source.durableRunId);
    await until(() => (existsSync(s.file("origin")) ? true : undefined), "origin file written");
    expect(existsSync(s.file("origin"))).toBe(true);
  }, 30_000);

  it("a Fork leaves it, and a sibling fork, answerable; each answer lands on its own run", async () => {
    const s = space("fork-siblings");
    const { origin, source } = await pausedOrigin(s, []);
    const fork = async (name: string) => {
      const child = await forkRun({ ...source, launch: s.launch([s.write(name), { text: `${name} done` }]) });
      await inactive(child.runId);
      await gateOf(child.runId);
      return child;
    };
    const one = await fork("one");
    const two = await fork("two");
    expect((await durableApprovals.listPending()).map((r) => r.runId).sort()).toEqual([source.durableRunId, one.runId, two.runId].sort());

    const written = () => ["origin", "one", "two"].filter((name) => existsSync(s.file(name)));
    await approve(two.runId);
    await until(() => (statusOf(two.runId) === "completed" ? true : undefined), "fork two to end");
    expect(written()).toEqual(["two"]);
    await deny(one.runId);
    await until(() => (statusOf(one.runId) === "completed" ? true : undefined), "fork one to end");
    expect(written()).toEqual(["two"]);
    await approve(source.durableRunId);
    await until(() => (statusOf(origin.runId) === "completed" ? true : undefined), "origin to end");
    expect(written()).toEqual(["origin", "two"]);
  }, 45_000);

  it("a paused origin nobody holds here (Cortex restarted) is not listed beside its fork", async () => {
    const s = space("origin-not-held");
    const { source } = await pausedOrigin(s, [s.write("child"), { text: "child done" }]);
    await durableApprovals.finalize(source.durableRunId);
    const child = await forkRun(source);
    await inactive(child.runId);
    await gateOf(child.runId);
    // The fork's agent reads the origin's store, where the origin still waits; an answer to it would find nobody.
    expect((await durableApprovals.listPending()).map((r) => r.runId)).toEqual([child.runId]);
    await approve(child.runId);
    expect(existsSync(s.file("origin"))).toBe(false);
  }, 30_000);

  it("the questions of an origin and its fork are listed once each, and answered separately", async () => {
    const s = space("fork-questions");
    const scenario: Scenario = [ask, { match: "blue", text: "You picked blue." }, { text: "no answer reached me" }];
    const origin = await startRun(s, [{ toolCall: { name: "brief", args: {} } }, ...scenario]);
    const source = await sourceOf(s, origin, scenario);
    const child = await forkRun(source);
    await inactive(child.runId);
    await questionOf(child.runId);
    const asked = async () => (await Effect.runPromise(runner.listPendingInteractions())).map((r) => r.runId).sort();
    expect(await asked()).toEqual([source.durableRunId, child.runId].sort());
    expect(await answer(child.runId)).toMatchObject({ success: true, output: "You picked blue." });
    expect(await asked()).toEqual([source.durableRunId]);
    expect(await answer(source.durableRunId)).toMatchObject({ success: true, output: "You picked blue." });
  }, 30_000);

  it("a question of an origin nobody holds here (Cortex restarted) is not listed beside its fork", async () => {
    const s = space("question-not-held");
    const scenario: Scenario = [ask, { match: "blue", text: "You picked blue." }, { text: "no answer reached me" }];
    const origin = await startRun(s, [{ toolCall: { name: "brief", args: {} } }, ...scenario]);
    const source = await sourceOf(s, origin, scenario);
    await durableApprovals.finalize(source.durableRunId);
    const child = await forkRun(source);
    await inactive(child.runId);
    await questionOf(child.runId);
    expect((await Effect.runPromise(runner.listPendingInteractions())).map((r) => r.runId)).toEqual([child.runId]);
    await answer(child.runId);
  }, 30_000);

  // The latest step of a waiting run is its open gate, so the fork asks for the origin's own call again. The origin
  // gets the opposite answer afterwards: each answer must count for its own run only.
  for (const [childAnswer, originAnswer] of [["approved", "denied"], ["denied", "approved"]] as const) {
    it(`a fork from the latest step of a waiting run can be ${childAnswer}, and its origin still answered`, async () => {
      const s = space(`fork-at-gate-${childAnswer}`);
      const { origin, source } = await pausedOrigin(s, [{ text: "child done" }]);
      const latest = await Effect.runPromise(
        Effect.flatMap(RunStoreService, (store) => store.latestCheckpoint(source.durableRunId)).pipe(Effect.provide(RunStoreLive(s.store))),
      );
      const child = await forkRun(source, latest!.iteration);
      await inactive(child.runId);
      expect((await gateOf(child.runId)).args).toEqual({ path: s.file("origin"), content: "origin" });
      expect((await durableApprovals.listPending()).map((r) => r.runId).sort()).toEqual([source.durableRunId, child.runId].sort());

      const ended = async (run: { runId: string }, answered: "approved" | "denied") => {
        await until(() => (statusOf(run.runId) === "completed" ? true : undefined), `${run.runId} to end (it is ${statusOf(run.runId)})`);
        expect(writesOf(run.runId)).toBe(answered === "approved" ? 1 : 0);
      };
      expect(await durableApprovals.decide(child.runId, childAnswer, "Asked twice.")).toEqual({ ok: true });
      await ended(child, childAnswer);
      expect(existsSync(s.file("origin"))).toBe(childAnswer === "approved");

      expect((await durableApprovals.listPending()).map((r) => r.runId)).toEqual([source.durableRunId]);
      expect(writesOf(origin.runId)).toBe(0);
      expect(await durableApprovals.decide(source.durableRunId, originAnswer, "Asked twice.")).toEqual({ ok: true });
      await ended(origin, originAnswer);
      expect(existsSync(s.file("origin"))).toBe(true);
    }, 30_000);
  }

  it("after the new run was approved, neither it nor the run it continued is offered for Continue", async () => {
    const s = space("parent-offered");
    const run = await launchAs("continue", s, [s.write("a"), { text: "wrote it" }]);
    await gateOf(run.durableRunId);
    await approve(run.durableRunId);
    await until(() => (statusOf(run.runId) === "completed" ? true : undefined), "the run to end");
    await until(
      async () => {
        const records = await Effect.runPromise(listDurableRuns({ dbPath: s.store }));
        return records.find((r) => r.runId === run.durableRunId && r.status === "completed");
      },
      "durable record completed",
    );
    const offered = await Effect.runPromise(findLoopStoppedRuns(runtime.rawDb, { activeRunIds: new Set() }));
    expect(offered.map((r) => r.runId).filter((id) => id === run.runId || id === run.parent)).toEqual([]);
    // The answer writes the new run's durable record again; it must still name the run it continues.
    const records = await Effect.runPromise(listDurableRuns({ dbPath: s.store }));
    const record = records.find((r) => r.runId === run.durableRunId);
    expect(record).toMatchObject({ status: "completed", continuedFrom: run.durableRunId.replace(/-cont-[0-9a-f]{8}$/, "") });
  }, 30_000);
});

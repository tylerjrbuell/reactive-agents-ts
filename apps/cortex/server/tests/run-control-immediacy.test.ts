// Run: bun run repo test apps/cortex/server/tests/run-control-immediacy.test.ts
/**
 * Pause / Stop / Terminate answer as soon as the control is accepted: the framework honours a stop only at
 * its next step, and waiting for that (stopGraceMs / settleTimeoutMs) used to sit on the HTTP request, so the
 * UI looked dead for seconds. The wait runs off the request now and the run's own events report the end.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { Database } from "bun:sqlite";
import { Effect, Layer } from "effect";
import type { ReactiveAgent } from "@reactive-agents/runtime";
import type { RunId } from "../types.js";
import { applySchema } from "../db/schema.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexIngestService } from "../services/ingest-service.js";
import { CortexRunnerService, makeCortexRunnerServiceLive, type CortexRunnerOptions } from "../services/runner-service.js";
import { deskRunControl, type ControlledRun } from "../services/desk-run-control.js";
import { runsRouter } from "../api/runs.js";
import { chatResumeRoute } from "../api/loop-stop-routes.js";
import { requestChatInterrupt, ChatRunControl, type ChatTurnInterruptPorts } from "../services/chat-run-control.js";
import type { InterruptableAgent } from "../services/run-interrupt.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

afterAll(() => rmTmpDirs());

const GRACE_MS = 1_500;
// Long grace / model delays for tests that prove escalation or terminate bypass them:
// wide enough that CI CPU contention cannot cause false negatives, while a broken wait would still fail.
const BYPASS_GRACE_MS = 10_000;
// One slow model call: the run sits inside the think lifecycle phase, where a graceful stop is not seen.
const slowRun = { provider: "test", prompt: "slow task", testScenario: [{ text: "late answer", delayMs: 15_000 }] };
const STOP_TAGS = new Set(["AgentStopped", "AgentTerminated", "ExecutionCancelled"]);

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function desk(options: CortexRunnerOptions = { stopGraceMs: GRACE_MS, settleTimeoutMs: GRACE_MS }) {
  const db = new Database(":memory:");
  applySchema(db);
  const events: { runId: string; tag: string }[] = [];
  const ingestLayer = Layer.succeed(CortexIngestService, {
    handleEvent: (_a, runId, msg) => Effect.sync(() => void events.push({ runId, tag: msg.event._tag })),
    getSubscriberCount: () => Effect.succeed(0),
  });
  const storeLayer = CortexStoreServiceLive(db);
  const runner = Effect.runSync(
    CortexRunnerService.pipe(
      Effect.provide(makeCortexRunnerServiceLive(options).pipe(Layer.provide(Layer.merge(storeLayer, ingestLayer)))),
    ),
  );
  const runnerLayer = Layer.succeed(CortexRunnerService, runner);
  const app = new Elysia().use(runsRouter(storeLayer, runnerLayer));
  const start = (params: Parameters<typeof runner.start>[0]) => Effect.runPromise(runner.start(params));
  const post = async (runId: string, verb: "pause" | "stop" | "terminate") => {
    const res = await app.handle(new Request(`http://localhost/api/runs/${runId}/${verb}`, { method: "POST" }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const waitFor = async (predicate: () => Promise<boolean> | boolean, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await predicate()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };
  const started = (runId: string, ms: number) =>
    waitFor(() => events.some((e) => e.runId === runId && e.tag === "AgentStarted"), ms);
  const durableActive = (runId: string, ms: number) =>
    waitFor(async () => {
      const active = await Effect.runPromise(runner.getActive());
      return (active.get(runId)?.agent.activeRunIds().length ?? 0) > 0;
    }, ms);
  const ended = (runId: string, ms: number) =>
    waitFor(() => events.some((e) => e.runId === runId && STOP_TAGS.has(e.tag)), ms);
  return { runner, start, post, started, durableActive, ended };
}

/**
 * Structural HTTP harness over the real `runsRouter` + `deskRunControl` with a mock stuck agent
 * and gated `endRun`. Proves Pause / Stop / Terminate return their HTTP ack without awaiting
 * teardown, `stopRun`/`pauseRun`, or `stopGraceMs` — zero wall-clock thresholds.
 */
function controlledDesk(stopGraceMs = 60_000) {
  const db = new Database(":memory:");
  applySchema(db);
  const storeLayer = CortexStoreServiceLive(db);

  let endRunCalls = 0;
  let endRunFinished = false;
  const endRunStarted = deferred();
  const releaseEndRun = deferred();
  const endRunDone = deferred();
  const releaseInterrupt = deferred<boolean>();

  const stuckAgent = {
    activeRunIds: () => ["durable-1"],
    pauseRun: () => releaseInterrupt.promise,
    stopRun: () => releaseInterrupt.promise,
    pause: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    terminate: () => Promise.resolve(),
  } as unknown as ReactiveAgent;

  const entry: ControlledRun = {
    runId: "run-stuck",
    agent: stuckAgent,
    control: { sawStopEvent: false },
  };
  const active = new Map([[entry.runId, entry]]);

  const controls = deskRunControl<ControlledRun>({
    stopGraceMs,
    endRun: () =>
      Effect.gen(function* () {
        endRunCalls += 1;
        endRunStarted.resolve();
        yield* Effect.promise(() => releaseEndRun.promise);
        endRunFinished = true;
        endRunDone.resolve();
      }),
  });

  const runnerLayer = Layer.succeed(CortexRunnerService, {
    pause: (runId: RunId) => (active.has(String(runId)) ? controls.pause(entry) : Effect.succeed("not-live" as const)),
    stop: (runId: RunId) => (active.has(String(runId)) ? controls.stop(entry) : Effect.succeed("not-live" as const)),
    terminate: (runId: RunId) => (active.has(String(runId)) ? controls.terminate(entry) : Effect.void),
    getActive: () => Effect.succeed(active as never),
  } as unknown as CortexRunnerService["Type"]);

  const app = new Elysia().use(runsRouter(storeLayer, runnerLayer));
  const post = async (verb: "pause" | "stop" | "terminate") => {
    const res = await app.handle(new Request(`http://localhost/api/runs/${entry.runId}/${verb}`, { method: "POST" }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  return {
    post,
    endRunStarted: endRunStarted.promise,
    releaseEndRun: releaseEndRun.resolve,
    releaseInterrupt: () => releaseInterrupt.resolve(false),
    endRunDone: endRunDone.promise,
    get endRunCalls() {
      return endRunCalls;
    },
    get endRunFinished() {
      return endRunFinished;
    },
  };
}

describe("desk Pause / Stop / Terminate never block the HTTP handler on the run or grace window", () => {
  it("POST /terminate returns its ack while endRun is still blocked on teardown", async () => {
    const h = controlledDesk();
    try {
      const out = await h.post("terminate");
      expect(out.status).toBe(200);
      expect(out.body).toMatchObject({ ok: true, runId: "run-stuck", kind: "terminate", accepted: true, outcome: "not-live", persisted: false });
      expect(typeof out.body.requestedAt).toBe("number");
      // Structural proof: the HTTP response returned before endRun could finish.
      expect(h.endRunFinished).toBe(false);
      await h.endRunStarted;
      expect(h.endRunCalls).toBe(1);
      h.releaseEndRun();
      await h.endRunDone;
      expect(h.endRunFinished).toBe(true);
    } finally {
      h.releaseEndRun();
      h.releaseInterrupt();
    }
  }, 15_000);

  it("POST /stop returns pending while stopRun never settles; a second POST /stop escalates without waiting for stopGraceMs", async () => {
    const h = controlledDesk(60_000);
    try {
      const first = await h.post("stop");
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ ok: true, runId: "run-stuck", kind: "stop", accepted: true, outcome: "pending", persisted: false });
      expect(h.endRunCalls).toBe(0);

      const second = await h.post("stop");
      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({ ok: true, runId: "run-stuck", kind: "stop", accepted: true, outcome: "pending", persisted: false });
      expect(h.endRunFinished).toBe(false);
      // Escalation invokes endRun immediately instead of waiting out the 60s grace window.
      await h.endRunStarted;
      expect(h.endRunCalls).toBe(1);
      h.releaseEndRun();
      await h.endRunDone;
      expect(h.endRunFinished).toBe(true);
    } finally {
      h.releaseEndRun();
      h.releaseInterrupt();
    }
  }, 15_000);

  it("POST /pause returns pending while pauseRun never settles", async () => {
    const h = controlledDesk(60_000);
    try {
      const out = await h.post("pause");
      expect(out.status).toBe(200);
      expect(out.body).toMatchObject({ ok: true, runId: "run-stuck", kind: "pause", accepted: true, outcome: "pending", persisted: false });
      expect(h.endRunCalls).toBe(0);
    } finally {
      h.releaseInterrupt();
    }
  }, 15_000);
});

describe("desk Pause / Stop / Terminate answer before the grace window", () => {
  it("Terminate of a run stuck in a slow model call answers at once, with the ack; the stop event still arrives", async () => {
    const { start, post, started, ended } = desk({ stopGraceMs: BYPASS_GRACE_MS, settleTimeoutMs: BYPASS_GRACE_MS });
    const { runId } = await start(slowRun);
    expect(await started(runId, 5_000)).toBe(true);
    const out = await post(runId, "terminate");
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, runId, kind: "terminate", accepted: true });
    expect(typeof out.body.requestedAt).toBe("number");
    // Finishes well before the 15s slow model call and 10s settle timeout.
    expect(await ended(runId, 5_000)).toBe(true);
    // A second Terminate (the run is gone or being torn down) is idempotent: same ack shape, no error.
    const again = await post(runId, "terminate");
    expect(again.status).toBe(200);
  }, 20_000);

  it("Stop of a durable run stuck in a slow model call answers at once (pending), then ends as stopped after the grace window", async () => {
    const { start, post, durableActive, ended } = desk({ stopGraceMs: GRACE_MS, settleTimeoutMs: 5_000 });
    const { runId } = await start({ ...slowRun, durableRuns: { enabled: true, dir: tmpDir("run-control-immediacy") } });
    expect(await durableActive(runId, 5_000)).toBe(true);
    const out = await post(runId, "stop");
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, runId, kind: "stop", accepted: true, outcome: "pending", persisted: false });
    expect(await ended(runId, 8_000)).toBe(true);
  }, 20_000);

  it("a second Stop while the first is pending ends the run at once (no second grace window)", async () => {
    const { start, post, durableActive, ended } = desk({ stopGraceMs: BYPASS_GRACE_MS, settleTimeoutMs: BYPASS_GRACE_MS });
    const { runId } = await start({ ...slowRun, durableRuns: { enabled: true, dir: tmpDir("run-control-immediacy-2") } });
    expect(await durableActive(runId, 5_000)).toBe(true);
    const first = await post(runId, "stop");
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, runId, kind: "stop", accepted: true, outcome: "pending" });
    const second = await post(runId, "stop");
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ ok: true, runId, kind: "stop", accepted: true, outcome: "pending" });
    // Ends well before the 10s grace window (proving escalation did not wait for it).
    expect(await ended(runId, 5_000)).toBe(true);
  }, 20_000);

  it("Pause of a run that is not live answers not-live with accepted:false (nothing was running)", async () => {
    const { post } = desk();
    const out = await post("nope", "pause");
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, kind: "pause", accepted: false, outcome: "not-live", persisted: false });
  }, 15_000);
});

/** A session whose durable run does not reach a step boundary for a long time (stopRun never answers). */
function stuckChat() {
  const aborted: string[] = [];
  const releaseInterrupt = deferred<boolean>();
  const stuckAgent: InterruptableAgent = {
    activeRunIds: () => ["r1"],
    pauseRun: () => releaseInterrupt.promise,
    stopRun: () => releaseInterrupt.promise,
  };
  const control = new ChatRunControl({ liveAgentOf: () => stuckAgent });
  const svc: ChatTurnInterruptPorts = {
    resume: { control },
    stopTurn: (sessionId, kind) => {
      aborted.push(`${sessionId}:${kind ?? "stop"}`);
      return true;
    },
  };
  return { svc, aborted, release: () => releaseInterrupt.resolve(false) };
}

describe("chat Stop / Pause answer before the grace window", () => {
  it("answers pending at once while the durable run is stuck; a repeat Stop ends the turn now", () => {
    const { svc, aborted, release } = stuckChat();
    try {
      const first = requestChatInterrupt(svc, "s1", "stop", 1234);
      expect(first).toMatchObject({ ok: true, kind: "stop", accepted: true, outcome: "pending", persisted: false, requestedAt: 1234 });
      expect(aborted).toEqual([]); // the framework is still being asked; the turn is not cut yet
      const second = requestChatInterrupt(svc, "s1", "stop");
      expect(second.outcome).toBe("pending");
      expect(aborted).toEqual(["s1:stop"]); // escalated
    } finally {
      release();
    }
  }, 15_000);

  it("a Pause with no live durable run ends the turn as a Stop, synchronously", () => {
    const aborted: string[] = [];
    const svc: ChatTurnInterruptPorts = {
      resume: { control: new ChatRunControl({ liveAgentOf: () => undefined }) },
      stopTurn: (s, k) => (aborted.push(`${s}:${k}`), true),
    };
    expect(requestChatInterrupt(svc, "s2", "pause")).toMatchObject({ accepted: true, stopped: true, outcome: "not-live" });
    expect(aborted).toEqual(["s2:stop"]);
  }, 15_000);

  it("the HTTP route answers pending before stopRun settles or the turn is aborted", async () => {
    const { svc, aborted, release } = stuckChat();
    try {
      const app = new Elysia().use(chatResumeRoute({ ...svc, getSession: () => ({}) } as never));
      const res = await app.handle(new Request("http://localhost/api/chat/sessions/s3/chat/stop", { method: "POST" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, accepted: true, outcome: "pending" });
      // Structural proof: the HTTP response returned while the background interrupt is still pending.
      expect(svc.resume.control.isAsked("s3")).toBe(true);
      expect(aborted).toEqual([]);
    } finally {
      release();
    }
  }, 15_000);
});

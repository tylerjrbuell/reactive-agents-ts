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
import { applySchema } from "../db/schema.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexIngestService } from "../services/ingest-service.js";
import { CortexRunnerService, makeCortexRunnerServiceLive } from "../services/runner-service.js";
import { runsRouter } from "../api/runs.js";
import { chatResumeRoute } from "../api/loop-stop-routes.js";
import { requestChatInterrupt, ChatRunControl, type ChatTurnInterruptPorts } from "../services/chat-run-control.js";
import type { InterruptableAgent } from "../services/run-interrupt.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

afterAll(() => rmTmpDirs());

const GRACE_MS = 1_500;
const FAST_MS = 400; // well under GRACE_MS: only a request that did not wait on the run passes
// One slow model call: the run sits inside the think lifecycle phase, where a graceful stop is not seen.
const slowRun = { provider: "test", prompt: "slow task", testScenario: [{ text: "late answer", delayMs: 6_000 }] };
const STOP_TAGS = new Set(["AgentStopped", "AgentTerminated", "ExecutionCancelled"]);

function desk() {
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
      Effect.provide(makeCortexRunnerServiceLive({ stopGraceMs: GRACE_MS, settleTimeoutMs: GRACE_MS }).pipe(Layer.provide(Layer.merge(storeLayer, ingestLayer)))),
    ),
  );
  const runnerLayer = Layer.succeed(CortexRunnerService, runner);
  const app = new Elysia().use(runsRouter(storeLayer, runnerLayer));
  const start = (params: Parameters<typeof runner.start>[0]) => Effect.runPromise(runner.start(params));
  const post = async (runId: string, verb: "pause" | "stop" | "terminate") => {
    const t0 = Date.now();
    const res = await app.handle(new Request(`http://localhost/api/runs/${runId}/${verb}`, { method: "POST" }));
    return { ms: Date.now() - t0, status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const ended = async (runId: string, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (events.some((e) => e.runId === runId && STOP_TAGS.has(e.tag))) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };
  return { runner, start, post, ended };
}

describe("desk Pause / Stop / Terminate answer before the grace window", () => {
  it("Terminate of a run stuck in a slow model call answers at once, with the ack; the stop event still arrives", async () => {
    const { start, post, ended } = desk();
    const { runId } = await start(slowRun);
    await new Promise((r) => setTimeout(r, 300));
    const out = await post(runId, "terminate");
    expect(out.status).toBe(200);
    expect(out.ms).toBeLessThan(FAST_MS);
    expect(out.body).toMatchObject({ ok: true, runId, kind: "terminate", accepted: true });
    expect(typeof out.body.requestedAt).toBe("number");
    expect(await ended(runId, 5_000)).toBe(true);
    // A second Terminate (the run is gone or being torn down) is idempotent: same ack shape, no error.
    const again = await post(runId, "terminate");
    expect(again.status).toBe(200);
  }, 20_000);

  it("Stop of a durable run stuck in a slow model call answers at once (pending), then ends as stopped after the grace window", async () => {
    const { start, post, ended } = desk();
    const { runId } = await start({ ...slowRun, durableRuns: { enabled: true, dir: tmpDir("run-control-immediacy") } });
    await new Promise((r) => setTimeout(r, 500));
    const out = await post(runId, "stop");
    expect(out.ms).toBeLessThan(FAST_MS);
    expect(out.body).toMatchObject({ ok: true, runId, kind: "stop", accepted: true });
    expect(["pending", "not-live", "persisted"]).toContain(out.body.outcome as string);
    expect(await ended(runId, 8_000)).toBe(true);
  }, 20_000);

  it("a second Stop while the first is pending ends the run at once (no second grace window)", async () => {
    const { start, post, ended } = desk();
    const { runId } = await start({ ...slowRun, durableRuns: { enabled: true, dir: tmpDir("run-control-immediacy-2") } });
    await new Promise((r) => setTimeout(r, 500));
    await post(runId, "stop");
    const t0 = Date.now();
    const second = await post(runId, "stop");
    expect(second.ms).toBeLessThan(FAST_MS);
    expect(await ended(runId, 1_200)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(GRACE_MS);
  }, 20_000);

  it("Pause of a run that is not live answers not-live with accepted:false (nothing was running)", async () => {
    const { post } = desk();
    const out = await post("nope", "pause");
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, kind: "pause", accepted: false, outcome: "not-live", persisted: false });
  });
});

/** A session whose durable run does not reach a step boundary for a long time (stopRun never answers). */
function stuckChat() {
  const aborted: string[] = [];
  const stuckAgent: InterruptableAgent = {
    activeRunIds: () => ["r1"],
    pauseRun: () => new Promise<boolean>(() => {}),
    stopRun: () => new Promise<boolean>(() => {}),
  };
  const control = new ChatRunControl({ liveAgentOf: () => stuckAgent });
  const svc: ChatTurnInterruptPorts = {
    resume: { control },
    stopTurn: (sessionId, kind) => {
      aborted.push(`${sessionId}:${kind ?? "stop"}`);
      return true;
    },
  };
  return { svc, aborted };
}

describe("chat Stop / Pause answer before the grace window", () => {
  it("answers pending at once while the durable run is stuck; a repeat Stop ends the turn now", () => {
    const { svc, aborted } = stuckChat();
    const first = requestChatInterrupt(svc, "s1", "stop", 1234);
    expect(first).toMatchObject({ ok: true, kind: "stop", accepted: true, outcome: "pending", persisted: false, requestedAt: 1234 });
    expect(aborted).toEqual([]); // the framework is still being asked; the turn is not cut yet
    const second = requestChatInterrupt(svc, "s1", "stop");
    expect(second.outcome).toBe("pending");
    expect(aborted).toEqual(["s1:stop"]); // escalated
  });

  it("a Pause with no live durable run ends the turn as a Stop, synchronously", () => {
    const aborted: string[] = [];
    const svc: ChatTurnInterruptPorts = {
      resume: { control: new ChatRunControl({ liveAgentOf: () => undefined }) },
      stopTurn: (s, k) => (aborted.push(`${s}:${k}`), true),
    };
    expect(requestChatInterrupt(svc, "s2", "pause")).toMatchObject({ accepted: true, stopped: true, outcome: "not-live" });
    expect(aborted).toEqual(["s2:stop"]);
  });

  it("the HTTP route answers within the bound even though stopRun never answers", async () => {
    const { svc } = stuckChat();
    const app = new Elysia().use(chatResumeRoute({ ...svc, getSession: () => ({}) } as never));
    const t0 = Date.now();
    const res = await app.handle(new Request("http://localhost/api/chat/sessions/s3/chat/stop", { method: "POST" }));
    expect(Date.now() - t0).toBeLessThan(FAST_MS);
    expect(await res.json()).toMatchObject({ ok: true, accepted: true, outcome: "pending" });
  });
});

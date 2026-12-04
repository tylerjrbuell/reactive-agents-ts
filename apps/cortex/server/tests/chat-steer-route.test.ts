// Steering a running chat turn (api/chat-steer-route.ts, services/chat-turn-steering.ts).
// Run: bun run repo test apps/cortex/server/tests/chat-steer-route.test.ts
import { afterAll, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { chatSteerRoute } from "../api/chat-steer-route.js";
import { getChatTurns } from "../db/chat-queries.js";
import { openDatabase } from "../db/schema.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { ChatTurnSteering } from "../services/chat-turn-steering.js";
import { rmDbFiles, tmpDbPath } from "./helpers/tmp-db.js";

type FakeEvent = Record<string, unknown>;
type Internal = { sessions: Map<string, { session: { runStream: unknown }; ingest?: unknown }> };

const path = tmpDbPath("chat-steer-route");
const db = openDatabase(path);
const svc = new ChatSessionService(db);
afterAll(async () => {
  await svc.disposeAll();
  db.close();
  rmDbFiles(path);
});

const app = new Elysia().use(chatSteerRoute(svc));
const steer = (sessionId: string, text: unknown) =>
  app.handle(
    new Request(`http://localhost/api/chat/sessions/${sessionId}/chat/steer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    }),
  );

/**
 * A fake run handle: streams until `release()`, steers like the framework (accepts non-empty text up to
 * 20 chars), and reports each accepted message as applied at iteration 2 when the stream resumes.
 */
function fakeHandle() {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const accepted: Array<{ id: string; text: string }> = [];
  async function* events(): AsyncGenerator<FakeEvent> {
    yield { _tag: "TextDelta", text: "working" };
    await gate;
    for (const m of accepted) yield { _tag: "SteeringApplied", id: m.id, iteration: 2 };
    yield { _tag: "StreamCompleted", output: "done", metadata: { tokensUsed: 5 }, taskId: "run-1" };
  }
  const handle = Object.assign(events(), {
    steer: (text: string) => {
      if (text.trim() === "") return { accepted: false as const, reason: "empty" as const };
      if (text.length > 20) return { accepted: false as const, reason: "too-long" as const };
      const id = `s${accepted.length + 1}`;
      accepted.push({ id, text });
      return { accepted: true as const, id };
    },
  });
  return { handle, release };
}

describe("POST /api/chat/sessions/:id/chat/steer", () => {
  it("queues the text onto the live turn, the stream reports it applied, and the stored trace keeps the row", async () => {
    const id = await svc.createSession({ agentConfig: { provider: "test", model: "test-model", enableTools: true } });
    await svc.chat(id, "warm");
    const { handle, release } = fakeHandle();
    (svc as unknown as Internal).sessions.get(id)!.session.runStream = () => handle;

    const seen: FakeEvent[] = [];
    const reading = (async () => {
      for await (const e of svc.chatStream(id, "go")) {
        seen.push(e as FakeEvent);
        if (e._tag === "TextDelta") {
          // The turn is live now: steer it, then let the run go on.
          const res = await steer(id, "also check b");
          expect(res.status).toBe(200);
          expect(await res.json()).toEqual({ accepted: true, id: "s1" });
          release();
        }
      }
    })();
    await reading;

    expect(seen.find((e) => e._tag === "SteeringApplied")).toMatchObject({ id: "s1", iteration: 2, text: "also check b" });
    const last = getChatTurns(db, id).filter((t) => t.role === "assistant").at(-1)!;
    expect(last.trace?.steering).toEqual([{ id: "s1", iteration: 2, text: "also check b" }]);
  });

  it("answers 409 no-live-run when no turn is streaming, and 404 for an unknown session", async () => {
    const id = await svc.createSession({ agentConfig: { provider: "test", model: "test-model", enableTools: true } });
    const none = await steer(id, "hello");
    expect(none.status).toBe(409);
    expect(await none.json()).toMatchObject({ accepted: false, reason: "no-live-run" });
    expect((await steer("nope", "hello")).status).toBe(404);
  });

  it("answers 422 for an empty or too-long text the run refused, and stops taking steering once the turn ends", async () => {
    const id = await svc.createSession({ agentConfig: { provider: "test", model: "test-model", enableTools: true } });
    await svc.chat(id, "warm");
    const { handle, release } = fakeHandle();
    (svc as unknown as Internal).sessions.get(id)!.session.runStream = () => handle;
    const statuses: Array<[number, unknown]> = [];
    for await (const e of svc.chatStream(id, "go")) {
      if (e._tag === "TextDelta") {
        for (const text of ["  ", "x".repeat(21)]) {
          const res = await steer(id, text);
          statuses.push([res.status, ((await res.json()) as { reason: string }).reason]);
        }
        release();
      }
    }
    expect(statuses).toEqual([[422, "empty"], [422, "too-long"]]);
    expect((await steer(id, "late")).status).toBe(409); // the turn ended: nothing to steer
  });
});

describe("POST /api/chat/sessions/:id/chat/steer with a runId", () => {
  const steerRun = (sessionId: string, runId: string) =>
    app.handle(
      new Request(`http://localhost/api/chat/sessions/${sessionId}/chat/steer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "also check b", runId }),
      }),
    );

  it("steers the live run it names and refuses another run's id, so a request that raced a turn boundary lands nowhere", async () => {
    const id = await svc.createSession({ agentConfig: { provider: "test", model: "test-model", enableTools: true } });
    await svc.chat(id, "warm");
    const { handle, release } = fakeHandle();
    (svc as unknown as Internal).sessions.get(id)!.session.runStream = () => handle;
    // The chat ingest reports the turn's chat root (a bus `AgentStarted`); this fake session has no bus, so stand in for it.
    (svc as unknown as Internal).sessions.get(id)!.ingest = {
      liveRootRunId: () => "run-2",
      beginTurn: () => {},
      closeOpenRuns: () => {},
      startedArgsOf: () => undefined,
      storeReceipt: () => {},
    };
    const statuses: number[] = [];
    const seen: unknown[] = [];
    for await (const e of svc.chatStream(id, "go")) {
      seen.push(e);
      if (e._tag === "TextDelta") {
        statuses.push((await steerRun(id, "run-1")).status); // the turn before: refused
        statuses.push((await steerRun(id, "run-2")).status);
        release();
      }
    }
    expect(statuses).toEqual([409, 200]);
    expect(seen).toContainEqual({ _tag: "ChatRunStarted", runId: "run-2" }); // the page learns which run it is steering
    expect(svc.turnStops.steering.runOf(id)).toBeUndefined(); // and the turn's end forgets it
  });

  it("answers 409 no-live-run when the session has no live run to match", async () => {
    const id = await svc.createSession({ agentConfig: { provider: "test", model: "test-model", enableTools: true } });
    const res = await steerRun(id, "run-1");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ accepted: false, reason: "no-live-run" });
  });
});

describe("ChatTurnSteering", () => {
  it("keeps one steer function per session and forgets it on detach", () => {
    const reg = new ChatTurnSteering();
    expect(reg.steer("s", "x")).toEqual({ accepted: false, reason: "no-live-run" });
    const detach = reg.attach("s", () => ({ accepted: true, id: "a" }));
    expect(reg.isLive("s")).toBe(true);
    expect(reg.steer("s", "hi")).toEqual({ accepted: true, id: "a" });
    expect(reg.textOf("s", "a")).toBe("hi");
    detach();
    expect(reg.isLive("s")).toBe(false);
    expect(reg.textOf("s", "a")).toBeUndefined();
  });
});

/**
 * `createRunDriver`: the one stream loop behind React `useRun`, Svelte `createRun` and Vue
 * `useRun`. Pins the ownership rule: only the latest `start` may publish, so a replaced, cancelled
 * or disposed stream's late events are dropped.
 */
import { describe, expect, test } from "bun:test";
import { createRunDriver, type FetchLike, type RunState } from "../src/index.js";
import { fixtureToSSE, type RunFixture } from "../src/testing/fixtures.js";

const ANSWER: RunFixture = {
  protocolVersion: 1,
  events: [
    { _tag: "TextDelta", text: "4", seq: 1 },
    { _tag: "StreamCompleted", output: "4", metadata: { cost: 0.001, tokensUsed: 10 }, runId: "r1", seq: 2 },
  ],
};
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** A stream the test feeds by hand; it ignores the abort signal, like a transport that has already buffered events. */
const handFed = () => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const signals: (AbortSignal | undefined)[] = [];
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  const send = (seq: number, event: Record<string, unknown>) =>
    controller?.enqueue(new TextEncoder().encode(`id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`));
  const fetchImpl: FetchLike = async (_input, init) => {
    signals.push(init?.signal ?? undefined);
    return new Response(body, { status: 200 });
  };
  return { fetchImpl, send, signals };
};
const answerFetch: FetchLike = async () => fixtureToSSE(ANSWER);

const drive = () => {
  const states: RunState[] = [];
  const driver = createRunDriver((s) => void states.push(s));
  return { driver, states, last: () => states.at(-1) };
};

describe("createRunDriver", () => {
  test("start publishes a fresh state, then one state per event, to completion", async () => {
    const { driver, states, last } = drive();
    driver.start({ endpoint: "/api/agent", body: { prompt: "2+2" }, fetchImpl: answerFetch });
    expect(states.map((s) => s.status)).toEqual(["idle"]);
    await settle();
    expect(states.map((s) => s.status)).toEqual(["idle", "streaming", "completed"]);
    expect([last()?.output, last()?.runId, last()?.lastSeq]).toEqual(["4", "r1", 2]);
    expect(last()?.cost).toEqual({ tokens: 10, usd: 0.001 });
  });

  test("the reduce options reach the state machine (objectMode parses the text)", async () => {
    const fixture: RunFixture = {
      protocolVersion: 1,
      events: [
        { _tag: "TextDelta", text: '{"city":"Oslo"}', seq: 1 },
        { _tag: "StreamCompleted", output: '{"city":"Oslo"}', metadata: {}, runId: "r1", seq: 2 },
      ],
    };
    const { driver, states } = drive();
    driver.start({ endpoint: "/api/agent", body: {}, fetchImpl: async () => fixtureToSSE(fixture) }, { objectMode: true });
    await settle();
    expect(states.some((s) => (s.object as { city?: string } | undefined)?.city === "Oslo")).toBe(true);
  });

  test("a second start aborts the first stream and drops everything it yields afterwards", async () => {
    const stale = handFed();
    const { driver, states, last } = drive();
    driver.start({ endpoint: "/api/agent", body: {}, fetchImpl: stale.fetchImpl });
    await settle();
    stale.send(1, { _tag: "TextDelta", text: "stale" });
    await settle();
    expect(last()?.text).toBe("stale");

    const from = states.length;
    driver.start({ endpoint: "/api/agent", body: {}, fetchImpl: answerFetch });
    expect(stale.signals[0]?.aborted).toBe(true);
    await settle();
    stale.send(2, { _tag: "TextDelta", text: " late" });
    stale.send(3, { _tag: "StreamCompleted", output: "late", metadata: {}, runId: "r0" });
    await settle();
    expect([last()?.status, last()?.output, last()?.runId]).toEqual(["completed", "4", "r1"]);
    expect(states.slice(from).some((s) => s.text.includes("stale") || s.runId === "r0")).toBe(false);
  });

  test("cancel aborts, publishes the current state as cancelled, and a late completion cannot undo it", async () => {
    const stale = handFed();
    const { driver, states, last } = drive();
    driver.start({ endpoint: "/api/agent", body: {}, fetchImpl: stale.fetchImpl });
    await settle();
    stale.send(1, { _tag: "TextDelta", text: "partial" });
    await settle();
    driver.cancel();
    expect(stale.signals[0]?.aborted).toBe(true);
    expect([last()?.status, last()?.text]).toEqual(["cancelled", "partial"]);
    const count = states.length;
    stale.send(2, { _tag: "StreamCompleted", output: "late", metadata: {}, runId: "r0" });
    await settle();
    expect(states.length).toBe(count);
  });

  test("cancel before any start publishes a cancelled idle state", () => {
    const { driver, last } = drive();
    driver.cancel();
    expect([last()?.status, last()?.text]).toEqual(["cancelled", ""]);
  });

  test("dispose aborts and publishes nothing more; the driver can start again", async () => {
    const stale = handFed();
    const { driver, states, last } = drive();
    driver.start({ endpoint: "/api/agent", body: {}, fetchImpl: stale.fetchImpl });
    await settle();
    const count = states.length;
    driver.dispose();
    expect(stale.signals[0]?.aborted).toBe(true);
    stale.send(1, { _tag: "TextDelta", text: "late" });
    await settle();
    expect(states.length).toBe(count);

    driver.start({ endpoint: "/api/agent", body: {}, fetchImpl: answerFetch });
    await settle();
    expect(last()?.status).toBe("completed");
  });

  test("a refused request ends in error with the server's reason", async () => {
    const { driver, last } = drive();
    driver.start({
      endpoint: "/api/agent",
      body: {},
      fetchImpl: async () => new Response(JSON.stringify({ error: "boom" }), { status: 422 }),
    });
    await settle();
    expect([last()?.status, last()?.error]).toEqual(["error", "HTTP 422: boom"]);
  });
});

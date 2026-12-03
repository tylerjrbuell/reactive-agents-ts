import { describe, expect, test } from "bun:test";
import { mockAgentEndpoint, type RunFixture } from "@reactive-agents/ui-core/testing";
import type { FetchLike, RunState } from "@reactive-agents/ui-core";
import { get } from "svelte/store";
import { createRun } from "../src/run.js";
import { createInteractions } from "../src/interactions.js";

const FIXTURE: RunFixture = {
  protocolVersion: 1,
  events: [
    { _tag: "TextDelta", text: "4", seq: 1 },
    { _tag: "StreamCompleted", output: "4", metadata: { cost: 0.001, tokensUsed: 10 }, runId: "r1", seq: 2 },
  ],
};
const fixtureFetch = (f: RunFixture): FetchLike => {
  const h = mockAgentEndpoint(f);
  return async (input, init) => h(new Request(new URL(String(input), "http://ra.test").toString(), init as RequestInit));
};
const collect = (store: { subscribe: (fn: (s: RunState) => void) => () => void }) => {
  const states: RunState[] = [];
  const unsub = store.subscribe((s) => states.push(s));
  return { states, unsub };
};
const settle = () => new Promise((r) => setTimeout(r, 50));
/** A stream the test feeds by hand; it ignores the abort signal, like a transport that has already buffered events. */
const handFed = () => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  const send = (seq: number, event: Record<string, unknown>) =>
    controller?.enqueue(new TextEncoder().encode(`id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`));
  return { response: new Response(body, { status: 200 }), send };
};
/** The first request gets the hand-fed stream, later ones the fixture. */
const firstThen = (first: Response, rest: FetchLike): FetchLike => {
  let n = 0;
  return (input, init) => (n++ === 0 ? Promise.resolve(first) : rest(input, init));
};

describe("createRun", () => {
  test("runs and reduces to completed", async () => {
    const store = createRun({ endpoint: "/api/agent", fetchImpl: fixtureFetch(FIXTURE) });
    const { states } = collect(store);
    store.run("2+2");
    await settle();
    const last = states.at(-1)!;
    expect(last.status).toBe("completed");
    expect(last.output).toBe("4");
    expect(last.runId).toBe("r1");
    expect(last.cost).toEqual({ tokens: 10, usd: 0.001 });
  });

  test("a superseded stream's late events never reach the new run's state", async () => {
    const stale = handFed();
    const store = createRun({ endpoint: "/api/agent", fetchImpl: firstThen(stale.response, fixtureFetch(FIXTURE)) });
    const { states } = collect(store);
    store.run("one");
    await settle();
    stale.send(1, { _tag: "TextDelta", text: "stale" });
    await settle();
    expect(states.at(-1)!.text).toBe("stale");
    const from = states.length;
    store.run("two");
    await settle();
    expect(states.at(-1)!.status).toBe("completed");
    stale.send(2, { _tag: "TextDelta", text: " late" });
    await settle();
    const last = states.at(-1)!;
    expect([last.status, last.output, last.runId]).toEqual(["completed", "4", "r1"]);
    expect(states.slice(from).some((s) => s.text.includes("stale") || s.status === "cancelled")).toBe(false);
  });

  test("a cancelled stream's late events do not undo the cancel", async () => {
    const stale = handFed();
    const store = createRun({ endpoint: "/api/agent", fetchImpl: firstThen(stale.response, fixtureFetch(FIXTURE)) });
    const { states } = collect(store);
    store.run("one");
    await settle();
    stale.send(1, { _tag: "TextDelta", text: "partial" });
    await settle();
    store.cancel();
    stale.send(2, { _tag: "StreamCompleted", output: "late", metadata: {}, runId: "r0" });
    await settle();
    const last = states.at(-1)!;
    expect([last.status, last.text, last.output]).toEqual(["cancelled", "partial", undefined]);
  });

  test("pauses on a question; respond answers it; the first stream is over, even on a response left open; reattach from the last seq finishes the run", async () => {
    const question = { runId: "r2", interactionId: "i1", kind: "choice" as const, prompt: "Which colour?", schema: {} };
    const answered: RunFixture = {
      protocolVersion: 1,
      events: [
        { _tag: "RunAttached", runId: "r2", status: "streaming", resumeCursor: 1, protocolVersion: 1, seq: 1 },
        { _tag: "TextDelta", text: "blue it is", seq: 2 },
        { _tag: "StreamCompleted", output: "blue it is", metadata: {}, runId: "r2", seq: 3 },
      ],
    };
    const first = handFed();
    const resumed = fixtureFetch(answered);
    const calls: Array<[string, string, unknown]> = [];
    const fetchImpl: FetchLike = (input, init) => {
      const method = init?.method ?? "GET";
      calls.push([method, String(input), typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined]);
      if (calls.length === 1) return Promise.resolve(first.response);
      if (String(input) === "/api/interaction") return Promise.resolve(new Response(JSON.stringify({ success: true, output: "answered" }), { status: 200 }));
      return resumed(input, init);
    };
    const store = createRun({ endpoint: "/api/agent", fetchImpl });
    const interactions = createInteractions({ interactionEndpoint: "/api/interaction", fetchImpl });
    const { states } = collect(store);
    store.run("pick a colour");
    await settle();
    first.send(1, { _tag: "StreamCompleted", output: "", metadata: {}, runId: "r2", pendingInteraction: question });
    await settle();
    expect(states.at(-1)!.status).toBe("awaiting-interaction");
    expect(states.at(-1)!.pendingInteraction).toEqual(question);

    expect(await interactions.respond("r2", "i1", "blue")).toEqual({ success: true, output: "answered" });
    expect(calls[1]).toEqual(["POST", "/api/interaction", { runId: "r2", interactionId: "i1", value: "blue" }]);

    // The server writes the rest of the run to the response that reported the pause: nobody reads it.
    first.send(2, { _tag: "TextDelta", text: "blue it is" });
    first.send(3, { _tag: "StreamCompleted", output: "blue it is", metadata: {}, runId: "r2" });
    await settle();
    expect(calls).toHaveLength(2);
    const paused = states.at(-1)!;
    expect([paused.status, paused.text, paused.lastSeq]).toEqual(["awaiting-interaction", "", 1]);

    store.reattach("r2", get(store).lastSeq);
    await settle();
    expect(calls[2]?.slice(0, 2)).toEqual(["GET", "/api/agent/r2?cursor=1"]);
    const last = states.at(-1)!;
    expect(last.status).toBe("completed");
    expect(last.output).toBe("blue it is");
    expect(last.pendingInteraction).toBeUndefined();
  });
});

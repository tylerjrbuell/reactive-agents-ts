import { describe, expect, test } from "bun:test";
import { mockAgentEndpoint, type RunFixture } from "@reactive-agents/ui-core/testing";
import type { FetchLike, SteeringReceipt } from "@reactive-agents/ui-core";
import { get } from "svelte/store";
import { createRun } from "../src/run.js";
import { createAgentStream } from "../src/agent-stream.js";

const FIXTURE: RunFixture = {
  protocolVersion: 1,
  events: [
    { _tag: "SteeringApplied", id: "m1", iteration: 2, seq: 1 },
    { _tag: "StreamCompleted", output: "4", metadata: {}, runId: "r1", unconsumedSteering: [{ id: "m9", text: "late", queuedAt: 1 }], seq: 2 },
  ],
};
const runFetch = (): FetchLike => {
  const h = mockAgentEndpoint(FIXTURE);
  return async (input, init) => h(new Request(new URL(String(input), "http://ra.test").toString(), init as RequestInit));
};
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("steer", () => {
  test("createRun.steer returns the adapter's receipt, accepted and rejected", async () => {
    const accepted: SteeringReceipt = { accepted: true, id: "m1" };
    const rejected: SteeringReceipt = { accepted: false, reason: "queue-full" };
    let next: SteeringReceipt = accepted;
    const run = createRun({ endpoint: "/api/agent", fetchImpl: runFetch(), steer: () => next });
    expect(await run.steer("left")).toEqual(accepted);
    next = rejected;
    expect(await run.steer("left")).toEqual(rejected);
  });

  test("the new event shapes reach the store", async () => {
    const run = createRun({ endpoint: "/api/agent", fetchImpl: runFetch() });
    run.run("go");
    await settle();
    const events = get(run).events;
    expect(events.some((e) => e._tag === "SteeringApplied" && e.id === "m1" && e.iteration === 2)).toBe(true);
    const done = events.find((e) => e._tag === "StreamCompleted");
    expect(done?._tag === "StreamCompleted" && done.unconsumedSteering?.[0]?.id).toBe("m9");
  });

  test("steerUrl posts the followed run's id", async () => {
    const posted: unknown[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      if (String(input) === "/api/steer") {
        posted.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ accepted: true, id: "m3" }));
      }
      return runFetch()(input, init);
    };
    const run = createRun({ endpoint: "/api/agent", fetchImpl, steerUrl: "/api/steer" });
    run.run("go");
    await settle();
    expect(await run.steer("shorter")).toEqual({ accepted: true, id: "m3" });
    expect(posted).toEqual([{ text: "shorter", runId: "r1" }]);
  });

  test("createAgentStream.steer posts { text, runId } to steerUrl with the stream's requestInit headers", async () => {
    const posted: Array<{ body: unknown; auth: string | null }> = [];
    const realFetch = globalThis.fetch;
    const handler = mockAgentEndpoint(FIXTURE);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/steer") {
        posted.push({ body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify({ accepted: true, id: "m3" }));
      }
      return handler(new Request(new URL(String(input), "http://ra.test").toString(), init));
    }) as typeof fetch;
    try {
      const agent = createAgentStream("/api/agent", { headers: { Authorization: "Bearer t" } }, { steerUrl: "/api/steer" });
      agent.run("go");
      await settle();
      expect(await agent.steer("shorter")).toEqual({ accepted: true, id: "m3" });
      expect(posted).toEqual([{ body: { text: "shorter", runId: "r1" }, auth: "Bearer t" }]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("createAgentStream exposes steer; without an adapter the run is not live", async () => {
    const agent = createAgentStream("/api/agent", undefined, { steer: () => ({ accepted: false, reason: "too-long" }) });
    expect(await agent.steer("x")).toEqual({ accepted: false, reason: "too-long" });
    expect(await createAgentStream("/api/agent").steer("x")).toEqual({ accepted: false, reason: "no-live-run" });
  });
});

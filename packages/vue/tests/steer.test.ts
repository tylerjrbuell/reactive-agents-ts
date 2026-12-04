import { describe, expect, test } from "bun:test";
import { effectScope } from "vue";
import { fixtureToSSE, type RunFixture } from "@reactive-agents/ui-core/testing";
import type { FetchLike, SteeringReceipt } from "@reactive-agents/ui-core";
import { useAgentStream, useRun } from "../src/index.js";

const FIXTURE: RunFixture = {
  protocolVersion: 1,
  events: [
    { _tag: "SteeringApplied", id: "m1", iteration: 2, seq: 1 },
    { _tag: "StreamCompleted", output: "4", metadata: {}, runId: "r1", unconsumedSteering: [{ id: "m9", text: "late", queuedAt: 1 }], seq: 2 },
  ],
};
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("steer", () => {
  test("useRun.steer returns the adapter's receipt, accepted and rejected", async () => {
    const accepted: SteeringReceipt = { accepted: true, id: "m1" };
    const rejected: SteeringReceipt = { accepted: false, reason: "queue-full" };
    let next: SteeringReceipt = accepted;
    const scope = effectScope();
    const rail = scope.run(() => useRun({ endpoint: "/api/agent", steer: () => next }))!;
    expect(await rail.steer("left")).toEqual(accepted);
    next = rejected;
    expect(await rail.steer("left")).toEqual(rejected);
    scope.stop();
  });

  test("the new event shapes reach state.events", async () => {
    const scope = effectScope();
    const rail = scope.run(() => useRun({ endpoint: "/api/agent", fetchImpl: async () => fixtureToSSE(FIXTURE) }))!;
    rail.run("go");
    await settle();
    const events = rail.state.value.events;
    expect(events.some((e) => e._tag === "SteeringApplied" && e.id === "m1" && e.iteration === 2)).toBe(true);
    const done = events.find((e) => e._tag === "StreamCompleted");
    expect(done?._tag === "StreamCompleted" && done.unconsumedSteering?.[0]?.id).toBe("m9");
    scope.stop();
  });

  test("steerUrl posts the followed run's id", async () => {
    const posted: unknown[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      if (String(input) === "/api/steer") {
        posted.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ accepted: true, id: "m3" }));
      }
      return fixtureToSSE(FIXTURE);
    };
    const scope = effectScope();
    const rail = scope.run(() => useRun({ endpoint: "/api/agent", fetchImpl, steerUrl: "/api/steer" }))!;
    rail.run("go");
    await settle();
    expect(await rail.steer("shorter")).toEqual({ accepted: true, id: "m3" });
    expect(posted).toEqual([{ text: "shorter", runId: "r1" }]);
    scope.stop();
  });

  test("useAgentStream.steer posts { text, runId } to steerUrl with the stream's requestInit headers", async () => {
    const posted: Array<{ body: unknown; auth: string | null }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/steer") {
        posted.push({ body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify({ accepted: true, id: "m3" }));
      }
      return fixtureToSSE(FIXTURE);
    }) as typeof fetch;
    try {
      const stream = useAgentStream("/api/agent", { headers: { Authorization: "Bearer t" } }, { steerUrl: "/api/steer" });
      await stream.run("go");
      expect(await stream.steer("shorter")).toEqual({ accepted: true, id: "m3" });
      expect(posted).toEqual([{ body: { text: "shorter", runId: "r1" }, auth: "Bearer t" }]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("useAgentStream exposes steer; without an adapter the run is not live", async () => {
    const stream = useAgentStream("/api/agent", undefined, { steer: () => ({ accepted: false, reason: "too-long" }) });
    expect(await stream.steer("x")).toEqual({ accepted: false, reason: "too-long" });
    expect(await useAgentStream("/api/agent").steer("x")).toEqual({ accepted: false, reason: "no-live-run" });
  });
});

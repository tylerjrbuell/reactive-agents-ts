import { describe, expect, test } from "bun:test";
import { withHappyDom } from "./happy-dom.js";
import { renderHook, waitFor, act } from "@testing-library/react";
import { mockAgentEndpoint, type RunFixture } from "@reactive-agents/ui-core/testing";
import type { FetchLike, SteeringReceipt } from "@reactive-agents/ui-core";
import { useRun } from "../src/hooks/use-run.js";
import { useAgentStream } from "../src/hooks/use-agent-stream.js";

withHappyDom();

const FIXTURE: RunFixture = {
  protocolVersion: 1,
  events: [
    { _tag: "SteeringApplied", id: "m1", iteration: 2, seq: 1 },
    { _tag: "StreamCompleted", output: "4", metadata: {}, runId: "r1", unconsumedSteering: [{ id: "m9", text: "late", queuedAt: 1 }], seq: 2 },
  ],
};
const runFetch = (): FetchLike => {
  const handler = mockAgentEndpoint(FIXTURE);
  return async (input, init) => handler(new Request(new URL(String(input), "http://ra.test").toString(), init as RequestInit));
};

describe("steer", () => {
  test("useRun.steer returns the adapter's receipt, accepted and rejected", async () => {
    const accepted: SteeringReceipt = { accepted: true, id: "m1" };
    const rejected: SteeringReceipt = { accepted: false, reason: "queue-full" };
    let next: SteeringReceipt = accepted;
    const { result } = renderHook(() => useRun({ endpoint: "/api/agent", fetchImpl: runFetch(), steer: () => next }));
    expect(await result.current.steer("left")).toEqual(accepted);
    next = rejected;
    expect(await result.current.steer("left")).toEqual(rejected);
  });

  test("the new event shapes reach state.events", async () => {
    const { result } = renderHook(() => useRun({ endpoint: "/api/agent", fetchImpl: runFetch() }));
    act(() => result.current.run("go"));
    await waitFor(() => expect(result.current.state.status).toBe("completed"));
    expect(result.current.state.events.some((e) => e._tag === "SteeringApplied" && e.id === "m1" && e.iteration === 2)).toBe(true);
    const done = result.current.state.events.find((e) => e._tag === "StreamCompleted");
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
    const { result } = renderHook(() => useRun({ endpoint: "/api/agent", fetchImpl, steerUrl: "/api/steer" }));
    act(() => result.current.run("go"));
    await waitFor(() => expect(result.current.state.runId).toBe("r1"));
    expect(await result.current.steer("shorter")).toEqual({ accepted: true, id: "m3" });
    expect(posted).toEqual([{ text: "shorter", runId: "r1" }]);
  });

  test("useAgentStream.steer posts { text, runId } to steerUrl with the stream's requestInit headers", async () => {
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
      const { result } = renderHook(() => useAgentStream("/api/agent", { headers: { Authorization: "Bearer t" } }, { steerUrl: "/api/steer" }));
      act(() => result.current.run("go"));
      await waitFor(() => expect(result.current.status).toBe("completed"));
      expect(await result.current.steer("shorter")).toEqual({ accepted: true, id: "m3" });
      expect(posted).toEqual([{ body: { text: "shorter", runId: "r1" }, auth: "Bearer t" }]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("useAgentStream exposes steer; without an adapter the run is not live", async () => {
    const { result } = renderHook(() => useAgentStream("/api/agent", undefined, { steer: () => ({ accepted: false, reason: "too-long" }) }));
    expect(await result.current.steer("x")).toEqual({ accepted: false, reason: "too-long" });
    const bare = renderHook(() => useAgentStream("/api/agent"));
    expect(await bare.result.current.steer("x")).toEqual({ accepted: false, reason: "no-live-run" });
  });
});

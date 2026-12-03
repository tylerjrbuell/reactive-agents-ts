import { describe, expect, test } from "bun:test";
import { withHappyDom } from "./happy-dom.js";
import { renderHook, waitFor, act } from "@testing-library/react";
import { mockAgentEndpoint, type RunFixture } from "@reactive-agents/ui-core/testing";
import type { FetchLike } from "@reactive-agents/ui-core";
import { useRun } from "../src/hooks/use-run.js";
import { useInteractions } from "../src/hooks/use-interactions.js";

withHappyDom();

const FIXTURE: RunFixture = {
  protocolVersion: 1,
  events: [
    { _tag: "TextDelta", text: "4", seq: 1 },
    { _tag: "StreamCompleted", output: "4", metadata: { cost: 0.001, tokensUsed: 10 }, runId: "r1", seq: 2 },
  ],
};

const fixtureFetch = (fixture: RunFixture): FetchLike => {
  const handler = mockAgentEndpoint(fixture);
  return async (input, init) => handler(new Request(new URL(String(input), "http://ra.test").toString(), init as RequestInit));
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

describe("useRun", () => {
  test("runs a prompt and reduces to completed state", async () => {
    const { result } = renderHook(() => useRun({ endpoint: "/api/agent", fetchImpl: fixtureFetch(FIXTURE) }));
    expect(result.current.state.status).toBe("idle");
    act(() => result.current.run("2+2"));
    await waitFor(() => expect(result.current.state.status).toBe("completed"));
    expect(result.current.state.output).toBe("4");
    expect(result.current.state.runId).toBe("r1");
    expect(result.current.state.cost).toEqual({ tokens: 10, usd: 0.001 });
  });

  test("auto-runs on mount when opts.auto is set", async () => {
    const { result } = renderHook(() =>
      useRun({ endpoint: "/api/agent", fetchImpl: fixtureFetch(FIXTURE), auto: { prompt: "go" } }),
    );
    await waitFor(() => expect(result.current.state.status).toBe("completed"));
    expect(result.current.state.output).toBe("4");
  });

  test("a superseded stream's late events never reach the new run's state", async () => {
    const stale = handFed();
    const fetchImpl = firstThen(stale.response, fixtureFetch(FIXTURE));
    const seen: string[] = [];
    const { result } = renderHook(() => {
      const rail = useRun({ endpoint: "/api/agent", fetchImpl });
      seen.push(`${rail.state.status}:${rail.state.text}`);
      return rail;
    });
    act(() => result.current.run("one"));
    await act(async () => {
      await settle();
      stale.send(1, { _tag: "TextDelta", text: "stale" });
      await settle();
    });
    expect(result.current.state.text).toBe("stale");
    const from = seen.length;
    act(() => result.current.run("two"));
    await waitFor(() => expect(result.current.state.status).toBe("completed"));
    await act(async () => {
      stale.send(2, { _tag: "TextDelta", text: " late" });
      await settle();
    });
    expect([result.current.state.status, result.current.state.output, result.current.state.runId]).toEqual(["completed", "4", "r1"]);
    expect(seen.slice(from).some((s) => s.includes("stale") || s.startsWith("cancelled"))).toBe(false);
  });

  test("a cancelled stream's late events do not undo the cancel", async () => {
    const stale = handFed();
    const fetchImpl = firstThen(stale.response, fixtureFetch(FIXTURE));
    const { result } = renderHook(() => useRun({ endpoint: "/api/agent", fetchImpl }));
    act(() => result.current.run("one"));
    await act(async () => {
      await settle();
      stale.send(1, { _tag: "TextDelta", text: "partial" });
      await settle();
    });
    act(() => result.current.cancel());
    await act(async () => {
      stale.send(2, { _tag: "StreamCompleted", output: "late", metadata: {}, runId: "r0" });
      await settle();
    });
    expect([result.current.state.status, result.current.state.text, result.current.state.output]).toEqual(["cancelled", "partial", undefined]);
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
    const { result } = renderHook(() => ({
      run: useRun({ endpoint: "/api/agent", fetchImpl }),
      interactions: useInteractions({ interactionEndpoint: "/api/interaction", fetchImpl }),
    }));
    act(() => result.current.run.run("pick a colour"));
    await act(async () => {
      await settle();
      first.send(1, { _tag: "StreamCompleted", output: "", metadata: {}, runId: "r2", pendingInteraction: question });
      await settle();
    });
    expect(result.current.run.state.status).toBe("awaiting-interaction");
    expect(result.current.run.state.pendingInteraction).toEqual(question);

    let answer: { success: boolean; output: string } | undefined;
    await act(async () => {
      answer = await result.current.interactions.respond("r2", "i1", "blue");
    });
    expect(answer).toEqual({ success: true, output: "answered" });
    expect(calls[1]).toEqual(["POST", "/api/interaction", { runId: "r2", interactionId: "i1", value: "blue" }]);

    // The server writes the rest of the run to the response that reported the pause: nobody reads it.
    await act(async () => {
      first.send(2, { _tag: "TextDelta", text: "blue it is" });
      first.send(3, { _tag: "StreamCompleted", output: "blue it is", metadata: {}, runId: "r2" });
      await settle();
    });
    expect(calls).toHaveLength(2);
    expect([result.current.run.state.status, result.current.run.state.text, result.current.run.state.lastSeq]).toEqual(["awaiting-interaction", "", 1]);

    act(() => result.current.run.reattach("r2", result.current.run.state.lastSeq));
    await act(async () => {
      await settle();
    });
    expect(calls[2]?.slice(0, 2)).toEqual(["GET", "/api/agent/r2?cursor=1"]);
    expect(result.current.run.state.status).toBe("completed");
    expect(result.current.run.state.output).toBe("blue it is");
    expect(result.current.run.state.pendingInteraction).toBeUndefined();
  });
});

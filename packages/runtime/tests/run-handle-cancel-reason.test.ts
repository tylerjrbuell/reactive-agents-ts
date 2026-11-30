// Run: bun test packages/runtime/tests/run-handle-cancel-reason.test.ts --timeout 20000
/**
 * StreamCancelled.reason is a string, and the RunHandle verbs carry their
 * `opts.reason` into it (#299 follow-up).
 *
 * Before: `_runStreamImpl` yielded `reason: signal.reason ?? 'Cancelled'`, so a
 * plain `terminate()` put the AbortError DOMException into a field typed
 * `string` (`rax run --events jsonl` printed `{line,column,sourceURL}`), and
 * `stop(opts)` / `terminate(opts)` dropped `opts.reason` on the floor.
 */
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { ReactiveAgents } from "../src/builder.js";
import type { AgentStreamEvent } from "../src/stream-types.js";

const echoTool = {
  definition: {
    name: "echo-tool",
    description: "Echo the input",
    parameters: [{ name: "input", type: "string" as const, description: "Input", required: true }],
    riskLevel: "low" as const,
    timeoutMs: 5_000,
    requiresApproval: false,
    source: "function" as const,
  },
  handler: (args: Record<string, unknown>) => Effect.succeed(`echoed: ${String(args.input)}`),
};

/** A long tool loop, so the run is still live when the test cancels it. */
async function buildLoopingAgent(name: string) {
  return ReactiveAgents.create()
    .withName(name)
    .withTestScenario(
      Array.from({ length: 20 }, (_, i) => ({
        toolCall: { id: `t${i}`, name: "echo-tool", args: { input: String(i) } },
      })),
    )
    .withTools({ tools: [echoTool] })
    .withMaxIterations(20)
    .build();
}

/** Drain a stream, running `onFirst` after the first event; return the terminal event. */
async function cancelledEvent(
  events: AsyncIterable<AgentStreamEvent>,
  onFirst: () => void,
): Promise<AgentStreamEvent | undefined> {
  let last: AgentStreamEvent | undefined;
  let first = true;
  for await (const event of events) {
    if (first) {
      first = false;
      onFirst();
    }
    last = event;
  }
  return last;
}

describe("StreamCancelled.reason", () => {
  it("terminate({ reason }) carries the reason", async () => {
    const agent = await buildLoopingAgent("cancel-reason-terminate");
    try {
      const handle = agent.runStream("echo numbers until told to stop");
      const end = await cancelledEvent(handle, () => handle.terminate({ reason: "SIGINT" }));
      expect(end?._tag).toBe("StreamCancelled");
      if (end?._tag === "StreamCancelled") expect(end.reason).toBe("SIGINT");
    } finally {
      await agent.dispose();
    }
  }, 20000);

  it("terminate() with no reason yields the string default, not the AbortError", async () => {
    const agent = await buildLoopingAgent("cancel-reason-default");
    try {
      const handle = agent.runStream("echo numbers until told to stop");
      const end = await cancelledEvent(handle, () => handle.terminate());
      expect(end?._tag).toBe("StreamCancelled");
      if (end?._tag === "StreamCancelled") {
        expect(typeof end.reason).toBe("string");
        expect(end.reason).toBe("Cancelled");
      }
    } finally {
      await agent.dispose();
    }
  }, 20000);

  it("a stop({ reason }) escalated by a bare terminate() keeps the stop's reason", async () => {
    const agent = await buildLoopingAgent("cancel-reason-stop-then-terminate");
    try {
      const handle = agent.runStream("echo numbers until told to stop");
      const end = await cancelledEvent(handle, () => {
        handle.stop({ reason: "SIGTERM" });
        handle.terminate();
      });
      expect(end?._tag).toBe("StreamCancelled");
      if (end?._tag === "StreamCancelled") expect(end.reason).toBe("SIGTERM");
    } finally {
      await agent.dispose();
    }
  }, 20000);

  it("a caller's AbortSignal aborted with a string reason carries it; a bare abort() gives the default", async () => {
    const agent = await buildLoopingAgent("cancel-reason-user-signal");
    try {
      const withReason = new AbortController();
      const endA = await cancelledEvent(
        agent.runStream("echo numbers until told to stop", { signal: withReason.signal }),
        () => withReason.abort("deadline"),
      );
      expect(endA?._tag).toBe("StreamCancelled");
      if (endA?._tag === "StreamCancelled") expect(endA.reason).toBe("deadline");

      const bare = new AbortController();
      const endB = await cancelledEvent(
        agent.runStream("echo numbers until told to stop", { signal: bare.signal }),
        () => bare.abort(),
      );
      expect(endB?._tag).toBe("StreamCancelled");
      if (endB?._tag === "StreamCancelled") expect(endB.reason).toBe("Cancelled");
    } finally {
      await agent.dispose();
    }
  }, 20000);
});

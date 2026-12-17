// Run: bun test packages/runtime/tests/a2a-cancel-interrupts-run.test.ts --timeout 20000
/**
 * T1 (design spec 2026-12-17-one-terminal-outcome.md §3.3, issue #383): an
 * A2A `tasks/cancel` stops the agent run behind the task, not only the task
 * record.
 *
 * Two halves must both hold. `packages/a2a` holds each executor fiber by task
 * id and interrupts it on `tasks/cancel`; `agent/serve-facade.ts`'s
 * `a2aExecutor` forwards Effect's interrupt `AbortSignal` into
 * `run(input, { taskId, signal })`, and `run()` turns an aborted signal into a
 * terminate (`AgentTerminated`). RED-ON-CUT: drop the forwarded signal and the
 * interrupt only abandons `run()`'s promise; once the gated provider call is
 * released the run makes its next provider call and never terminates.
 *
 * INJECTION SEAM: `.withReplayLLM()` with a wrapping `LLMService` layer (the
 * `makeCapturingLayer` pattern from stream-terminate-no-further-calls.test.ts)
 * that counts every provider call and parks the FIRST one on a Deferred, so
 * the cancel lands while a call is in flight. No live model.
 */
import { describe, expect, it } from "bun:test";
import { Deferred, Effect, Layer } from "effect";
import { LLMService, TestLLMService, type TestTurn } from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../src/builder.js";

interface Probe {
  /** Provider calls made (complete + stream). */
  count: number;
  /** True once the first (gated) provider call is parked on the gate. */
  inFlight: boolean;
}

/**
 * Wrap TestLLMService: count every call; the first call waits on `gate`
 * (interruptible `Deferred.await`) before it delegates.
 */
function makeGatedLayer(
  scenario: TestTurn[],
  probe: Probe,
  gate: Deferred.Deferred<void>,
): Layer.Layer<LLMService> {
  const base = TestLLMService(scenario);
  const enter = Effect.sync(() => {
    probe.count++;
    return probe.count;
  }).pipe(
    Effect.flatMap((n) =>
      n === 1
        ? Effect.sync(() => {
            probe.inFlight = true;
          }).pipe(Effect.zipRight(Deferred.await(gate)))
        : Effect.void,
    ),
  );
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: (request) => enter.pipe(Effect.zipRight(Effect.suspend(() => base.complete(request)))),
      stream: (request) => enter.pipe(Effect.zipRight(Effect.suspend(() => base.stream(request)))),
    }),
  );
}

/** Every turn calls the tool again (the last turn repeats), so an unstopped run keeps calling the provider. */
const SCENARIO: TestTurn[] = [{ toolCall: { name: "ping", args: { input: "again" } } }];

const pingTool = {
  definition: {
    name: "ping",
    description: "Answers pong",
    parameters: [{ name: "input", type: "string" as const, description: "Input", required: true }],
    riskLevel: "low" as const,
    timeoutMs: 5_000,
    requiresApproval: false,
    source: "function" as const,
  },
  handler: () => Effect.succeed("pong"),
};

interface RpcResponse {
  readonly result?: { readonly id: string; readonly status: { readonly state: string } };
  readonly error?: unknown;
}

async function rpc(port: number, method: string, params: unknown): Promise<RpcResponse> {
  const res = await fetch(`http://127.0.0.1:${port}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, id: "1" }),
  });
  return (await res.json()) as RpcResponse;
}

/** Poll `check` until it is true or `timeoutMs` passes; no fixed sleep as the sync. */
async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

describe("A2A tasks/cancel stops the agent run (T1)", () => {
  it("RED-ON-CUT: cancel during an in-flight provider call issues no further provider call and the run terminates", async () => {
    const probe: Probe = { count: 0, inFlight: false };
    const gate = Effect.runSync(Deferred.make<void>());
    const agent = await ReactiveAgents.create()
      .withName("a2a-cancel-run")
      .withTools({ tools: [pingTool] })
      .withMaxIterations(10)
      .withReplayLLM(makeGatedLayer(SCENARIO, probe, gate))
      .build();

    const terminatedTaskIds: string[] = [];
    const completedTaskIds: string[] = [];
    await agent.subscribe((event) => {
      if (event._tag === "AgentTerminated") terminatedTaskIds.push(event.taskId);
      if (event._tag === "AgentCompleted") completedTaskIds.push(event.taskId);
    });

    const handle = await agent.serveA2A({ port: 0, onError: () => undefined });
    try {
      const send = await rpc(handle.port, "message/send", {
        message: { role: "user", parts: [{ kind: "text", text: "ping until told to stop" }] },
      });
      expect(send.error).toBeUndefined();
      const taskId = send.result?.id ?? "";
      expect(taskId).not.toBe("");

      // The run is parked inside its first provider call.
      expect(await waitFor(() => probe.inFlight)).toBe(true);

      const cancel = await rpc(handle.port, "tasks/cancel", { id: taskId });
      expect(cancel.error).toBeUndefined();
      expect(cancel.result?.status.state).toBe("canceled");

      // Release the gate: an unstopped run now finishes the call and makes its next one.
      Effect.runSync(Deferred.succeed(gate, undefined));

      const terminated = await waitFor(() => terminatedTaskIds.includes(taskId));
      // Bounded window for the absence check only: an unstopped run's next
      // provider call lands well inside it.
      await new Promise((resolve) => setTimeout(resolve, 500));

      expect(probe.count).toBe(1);
      expect(terminated).toBe(true);
      expect(completedTaskIds).not.toContain(taskId);

      const got = await rpc(handle.port, "tasks/get", { id: taskId });
      expect(got.result?.status.state).toBe("canceled");
    } finally {
      Effect.runSync(Deferred.succeed(gate, undefined));
      await handle.stop();
      await agent.dispose();
    }
  }, 20000);
});

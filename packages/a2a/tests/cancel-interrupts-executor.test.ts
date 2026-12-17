// Run: bun test packages/a2a/tests/cancel-interrupts-executor.test.ts --timeout 15000
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { A2AHttpServer, createA2AHttpServer } from "../src/server/http-server.js";
import { createA2AServer } from "../src/server/a2a-server.js";
import type { AgentCard, JsonRpcResponse, A2ATask } from "../src/types.js";
import type { TaskExecutor } from "../src/server/task-handler.js";

/**
 * T2 (design spec 2026-12-17-one-terminal-outcome.md §3.3 part 1, issue #383):
 * `tasks/cancel` must interrupt the executor fiber that `message/send` started,
 * not only write `canceled` to the store. RED-ON-CUT: put `Effect.forkDaemon`
 * back in task-handler.ts and the interrupt flag is never set.
 */

const card: AgentCard = {
  name: "Cancel Test Agent",
  description: "An agent for testing that tasks/cancel stops the executor",
  version: "0.1.0",
  url: "http://localhost:0",
  provider: { organization: "Test Org" },
  capabilities: { streaming: false, pushNotifications: false },
};

interface Handle {
  readonly port: number;
  readonly stop: () => Promise<void>;
}

async function startTestServer(executor: TaskExecutor): Promise<Handle> {
  const layer = createA2AHttpServer(0, executor).pipe(Layer.provide(createA2AServer(card)));
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* A2AHttpServer;
      const port = yield* svc.start();
      return { port, stop: () => Effect.runPromise(svc.stop()) };
    }).pipe(Effect.provide(layer)),
  );
}

async function rpc(
  port: number,
  method: string,
  params: unknown,
  signal?: AbortSignal,
): Promise<JsonRpcResponse> {
  const res = await fetch(`http://127.0.0.1:${port}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, id: "1" }),
    signal,
  });
  return (await res.json()) as JsonRpcResponse;
}

/** Poll `check` until it is true or `timeoutMs` passes; no fixed sleep. */
async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

/** An executor that never finishes and records its start and its interruption. */
function neverExecutor() {
  const probe = { taskId: undefined as string | undefined, interrupted: false };
  const executor: TaskExecutor = (_input, taskId) =>
    Effect.sync(() => {
      probe.taskId = taskId;
    }).pipe(
      Effect.zipRight(Effect.never),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          probe.interrupted = true;
        }),
      ),
    );
  return { probe, executor };
}

const message = (text: string) => ({ role: "user", parts: [{ kind: "text", text }] });

const a2aCode = (res: JsonRpcResponse): unknown => {
  const data = res.error?.data;
  return typeof data === "object" && data !== null && "a2aCode" in data ? data.a2aCode : undefined;
};

describe("A2A tasks/cancel interrupts the executor (T2)", () => {
  it("RED-ON-CUT: non-blocking send, then cancel, interrupts the executor and the task stays canceled", async () => {
    const { probe, executor } = neverExecutor();
    const handle = await startTestServer(executor);
    try {
      const send = await rpc(handle.port, "message/send", { message: message("slow") });
      const task = send.result as A2ATask;
      expect(await waitFor(() => probe.taskId === task.id)).toBe(true);

      const cancel = await rpc(handle.port, "tasks/cancel", { id: task.id });
      expect(cancel.error).toBeUndefined();
      expect((cancel.result as A2ATask).status.state).toBe("canceled");

      expect(await waitFor(() => probe.interrupted)).toBe(true);
      const got = await rpc(handle.port, "tasks/get", { id: task.id });
      expect((got.result as A2ATask).status.state).toBe("canceled");
    } finally {
      await handle.stop();
    }
  });

  it("blocking send in flight: cancel returns the blocking caller a canceled task, not an error or a hang", async () => {
    const { probe, executor } = neverExecutor();
    const handle = await startTestServer(executor);
    try {
      const pending = rpc(
        handle.port,
        "message/send",
        { message: message("slow"), configuration: { blocking: true } },
        AbortSignal.timeout(3000),
      );
      expect(await waitFor(() => probe.taskId !== undefined)).toBe(true);
      const taskId = probe.taskId ?? "";

      const cancel = await rpc(handle.port, "tasks/cancel", { id: taskId });
      expect(cancel.error).toBeUndefined();

      const send = await pending;
      expect(send.error).toBeUndefined();
      const task = send.result as A2ATask;
      expect(task.id).toBe(taskId);
      expect(task.status.state).toBe("canceled");
      expect(probe.interrupted).toBe(true);
    } finally {
      await handle.stop();
    }
  });

  it("cancel of a completed task still fails INVALID_TASK_STATE and touches no other executor", async () => {
    const { probe, executor: never } = neverExecutor();
    const executor: TaskExecutor = (input, taskId) =>
      input === "fast" ? Effect.succeed("done") : never(input, taskId);
    const handle = await startTestServer(executor);
    try {
      const done = await rpc(handle.port, "message/send", {
        message: message("fast"),
        configuration: { blocking: true },
      });
      const doneTask = done.result as A2ATask;
      expect(doneTask.status.state).toBe("completed");

      const live = await rpc(handle.port, "message/send", { message: message("slow") });
      const liveTask = live.result as A2ATask;
      expect(await waitFor(() => probe.taskId === liveTask.id)).toBe(true);

      const cancel = await rpc(handle.port, "tasks/cancel", { id: doneTask.id });
      expect(a2aCode(cancel)).toBe("INVALID_TASK_STATE");

      const gotDone = await rpc(handle.port, "tasks/get", { id: doneTask.id });
      expect((gotDone.result as A2ATask).status.state).toBe("completed");
      const gotLive = await rpc(handle.port, "tasks/get", { id: liveTask.id });
      expect((gotLive.result as A2ATask).status.state).toBe("working");
      expect(probe.interrupted).toBe(false);
    } finally {
      await handle.stop();
    }
  });

  it("cancel of an unknown id still fails TASK_NOT_FOUND", async () => {
    const { executor } = neverExecutor();
    const handle = await startTestServer(executor);
    try {
      const cancel = await rpc(handle.port, "tasks/cancel", { id: "no-such-task" });
      expect(a2aCode(cancel)).toBe("TASK_NOT_FOUND");
    } finally {
      await handle.stop();
    }
  });

  it("server stop() interrupts a live executor", async () => {
    const { probe, executor } = neverExecutor();
    const handle = await startTestServer(executor);
    let stopped = false;
    try {
      const send = await rpc(handle.port, "message/send", { message: message("slow") });
      const task = send.result as A2ATask;
      expect(await waitFor(() => probe.taskId === task.id)).toBe(true);

      await handle.stop();
      stopped = true;
      expect(await waitFor(() => probe.interrupted)).toBe(true);
    } finally {
      if (!stopped) await handle.stop();
    }
  });

  it("RED-ON-CUT: stop() then start() on the same instance still runs new tasks to completion", async () => {
    // Cut: stop() closing the executor map (instead of clearing it) means
    // every later task is interrupted before it writes: message/send fails.
    const executor: TaskExecutor = (input) => Effect.succeed(`echo: ${input}`);
    const layer = createA2AHttpServer(0, executor).pipe(Layer.provide(createA2AServer(card)));
    const svc = await Effect.runPromise(A2AHttpServer.pipe(Effect.provide(layer)));
    await Effect.runPromise(svc.start());
    await Effect.runPromise(svc.stop());
    const port = await Effect.runPromise(svc.start());
    try {
      const send = await rpc(port, "message/send", { message: message("again") });
      expect(send.error).toBeUndefined();
      const task = send.result as A2ATask;

      let got: A2ATask | undefined;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && got?.status.state !== "completed") {
        got = (await rpc(port, "tasks/get", { id: task.id })).result as A2ATask;
      }
      expect(got?.status.state).toBe("completed");
      expect(JSON.stringify(got?.artifacts)).toContain("echo: again");
    } finally {
      await Effect.runPromise(svc.stop());
    }
  });

  it("happy path: non-blocking send without cancel still completes and tasks/get returns the output", async () => {
    const executor: TaskExecutor = (input) => Effect.succeed(`echo: ${input}`);
    const handle = await startTestServer(executor);
    try {
      const send = await rpc(handle.port, "message/send", { message: message("hello") });
      const task = send.result as A2ATask;

      let got: A2ATask | undefined;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && got?.status.state !== "completed") {
        got = (await rpc(handle.port, "tasks/get", { id: task.id })).result as A2ATask;
      }
      expect(got?.status.state).toBe("completed");
      expect(JSON.stringify(got?.artifacts)).toContain("echo: hello");
    } finally {
      await handle.stop();
    }
  });
});

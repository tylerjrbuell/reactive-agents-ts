// Run: bun test packages/runtime/tests/seam-serve-a2a-hardening.test.ts --timeout 20000
//
// Direct-import pin for agent/serve-facade.ts a2aExecutor (v0.20 security
// audit, A2A half of F3s): a failed run never sends its `error` text, or a
// `run()` rejection's message, to a remote A2A caller. The caller gets a
// failed task with the generic "Agent run failed"; the detail goes to
// `serveA2A({ onError })`.
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Effect, Either, Fiber } from "effect";
import { a2aExecutor, serveA2AFacade, type ServeA2AHandle, type ServeDeps } from "../src/agent/serve-facade.js";
import { RUN_FAILED_MESSAGE } from "../src/agent/decline-message.js";
import type { AgentResult } from "../src/builder/types.js";

const SECRET_ERROR = "ECONNREFUSED 10.0.0.7:5432 at /srv/app/internal/db.ts:42 (token=sk-internal-xyz)";

const failed = (extra: Partial<AgentResult> = {}): AgentResult =>
  ({ success: false, output: "", error: SECRET_ERROR, ...extra }) as AgentResult;

const handles: ServeA2AHandle[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop();
});

const failureText = async (executor: ReturnType<typeof a2aExecutor>): Promise<string> => {
  const out = await Effect.runPromise(Effect.either(executor("task", "task-1")));
  return Either.isLeft(out) ? out.left.message : `<succeeded: ${out.right}>`;
};

describe("a2aExecutor: failed runs", () => {
  it("RED-ON-CUT: a run error never reaches the caller; it goes to onError", async () => {
    const reported: unknown[] = [];
    const text = await failureText(a2aExecutor(async () => failed(), (e) => reported.push(e)));
    expect(text).toBe(RUN_FAILED_MESSAGE);
    expect(reported).toEqual([SECRET_ERROR]);
  });

  it("RED-ON-CUT: with no onError, the detail goes to one stderr line, never stdout or the caller", async () => {
    const stderr = spyOn(console, "error").mockImplementation(() => undefined);
    const stdout = spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const text = await failureText(a2aExecutor(async () => failed()));
      expect(text).toBe(RUN_FAILED_MESSAGE);
      expect(stderr.mock.calls).toEqual([[`[serveA2A] agent run failed: ${SECRET_ERROR}`]]);
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
  });

  it("RED-ON-CUT: a run() rejection's message never reaches the caller; onError gets the rejection", async () => {
    const reported: unknown[] = [];
    const text = await failureText(
      a2aExecutor(async () => Promise.reject(new RangeError(SECRET_ERROR)), (e) => reported.push(e)),
    );
    expect(text).toBe(RUN_FAILED_MESSAGE);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toBeInstanceOf(RangeError);
  });

  it("an abstaining run keeps its abstention wording", async () => {
    const text = await failureText(
      a2aExecutor(async () => failed({ abstention: { reason: "needs a tool I do not have" } } as Partial<AgentResult>), () => undefined),
    );
    expect(text).toBe("Agent declined to complete the task: needs a tool I do not have");
  });

  it("a throwing onError does not replace the caller's text", async () => {
    const text = await failureText(
      a2aExecutor(async () => failed(), () => {
        throw new TypeError("reporter broke");
      }),
    );
    expect(text).toBe(RUN_FAILED_MESSAGE);
  });

  it("A2A's taskId reaches run() (cancel correlation)", async () => {
    const seen: (string | undefined)[] = [];
    const run: ServeDeps["run"] = async (_input, options) => {
      seen.push(options?.taskId);
      return { success: true, output: "ok" } as AgentResult;
    };
    expect(await Effect.runPromise(a2aExecutor(run, () => undefined)("task", "task-7"))).toBe("ok");
    expect(seen).toEqual(["task-7"]);
  });
});

describe("serveA2AFacade over HTTP", () => {
  const send = async (port: number): Promise<{ result: { status: { state: string; message?: string } } }> =>
    (await fetch(`http://127.0.0.1:${port}/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "message/send",
        params: { message: { role: "user", parts: [{ kind: "text", text: "task" }] }, configuration: { blocking: true } },
        id: "1",
      }),
    }).then((r) => r.json())) as { result: { status: { state: string; message?: string } } };

  it("RED-ON-CUT: onError is forwarded; the task fails with the generic text only", async () => {
    const reported: unknown[] = [];
    const handle = await serveA2AFacade({ name: "failing", run: async () => failed() }, { port: 0, onError: (e) => reported.push(e) });
    handles.push(handle);
    const res = await send(handle.port);
    expect(res.result.status.state).toBe("failed");
    expect(res.result.status.message).toBe(RUN_FAILED_MESSAGE);
    expect(JSON.stringify(res)).not.toContain("ECONNREFUSED");
    expect(reported).toEqual([SECRET_ERROR]);
  }, 20000);

  it("a run() rejection over HTTP: generic text to the caller, the rejection to onError", async () => {
    const reported: unknown[] = [];
    const handle = await serveA2AFacade(
      { name: "rejecting", run: async () => Promise.reject(new RangeError(SECRET_ERROR)) },
      { port: 0, onError: (e) => reported.push(e) },
    );
    handles.push(handle);
    const res = await send(handle.port);
    expect(res.result.status.message).toBe(RUN_FAILED_MESSAGE);
    expect(JSON.stringify(res)).not.toContain("ECONNREFUSED");
    expect(reported[0]).toBeInstanceOf(RangeError);
  }, 20000);
});

// Design spec 2026-12-17-one-terminal-outcome.md §3.3 part 2 (issue #383):
// A2A `tasks/cancel` interrupts the executor fiber; the executor must turn
// that interrupt into an abort of run()'s signal, or the run keeps going.
describe("a2aExecutor: interrupt aborts run()", () => {
  it("RED-ON-CUT: interrupting the executor fiber aborts the signal run() was given", async () => {
    const seen: { signal?: AbortSignal } = {};
    let markCalled: () => void = () => undefined;
    const called = new Promise<void>((resolve) => {
      markCalled = resolve;
    });
    const run: ServeDeps["run"] = (_input, options) => {
      seen.signal = options?.signal;
      markCalled();
      return new Promise<AgentResult>(() => undefined);
    };
    const fiber = Effect.runFork(a2aExecutor(run, () => undefined)("task", "task-8"));
    await called;
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(seen.signal).toBeInstanceOf(AbortSignal);
    expect(seen.signal?.aborted).toBe(true);
  });

  it("a run that completes leaves its signal not aborted", async () => {
    const seen: { signal?: AbortSignal } = {};
    const run: ServeDeps["run"] = async (_input, options) => {
      seen.signal = options?.signal;
      return { success: true, output: "ok" } as AgentResult;
    };
    expect(await Effect.runPromise(a2aExecutor(run, () => undefined)("task", "task-9"))).toBe("ok");
    expect(seen.signal).toBeInstanceOf(AbortSignal);
    expect(seen.signal?.aborted).toBe(false);
  });
});

// File: tests/kernel/loop/run-control-realtime.test.ts
/**
 * Real-time run control (`kernel/loop/run-control-race.ts`).
 *
 * The think operation races its kernel step against the controller's
 * `onInterruption` seam, so pause and stop take hold mid model call instead
 * of at the next pass boundary. A running tool is cut only by terminate
 * (parent decision 2026-12-01). Scripted ThoughtKernels drive the REAL
 * runner; a fake controller mirrors the runtime RunController's pause / stop
 * / terminate / onInterruption semantics.
 *   1. stop during a hanging model call applies in <500ms; the run ends through
 *      the stop exit with the last committed state, and resuming that state
 *      continues the run consistently;
 *   2. pause during a model call freezes the run in <500ms, and the call is
 *      re-issued after resume;
 *   3. stop during a slow tool waits for it (one execution, result kept), then
 *      takes the stop exit;
 *   4. terminate during a slow tool cuts it in <500ms and records the effect
 *      as `interrupted` (kind `terminate`);
 *   5. pause during a tool lets the tool finish (one execution, `succeeded`),
 *      then freezes, and the run ends done;
 *   6. a controller without `onInterruption` keeps the pass-boundary behavior.
 */
import { describe, it, expect } from "bun:test";
import { Effect, Exit, Fiber, Option } from "effect";
import {
  rootContext,
  type RunControlKind,
  type RunControllerLike,
  type ToolEffectOutcome,
  type ToolEffectSpec,
} from "@reactive-agents/core";
import { bindRun, runControllerSlot, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { runKernel } from "../../../src/kernel/loop/runner.js";
import { deserializeKernelState } from "../../../src/kernel/state/kernel-codec.js";
import {
  transitionState,
  type KernelInput,
  type KernelRunOptions,
  type KernelState,
  type ThoughtKernel,
  type ToolServiceInstance,
} from "../../../src/kernel/state/kernel-state.js";
import { makeStep } from "../../../src/kernel/capabilities/sense/step-utils.js";
import { executeToolAndObserve } from "../../../src/kernel/capabilities/act/tool-observe.js";
import { mintToolEffectId } from "../../../src/kernel/capabilities/act/act.js";

const OPTIONS: KernelRunOptions = { maxIterations: 10, strategy: "reactive", kernelType: "react", taskId: "rt-control" };
const LATENCY_BAR_MS = 500;
const HANG = "3 seconds";

/** Fake controller with the runtime RunController's pause / stop / onInterruption semantics. */
class FakeController implements RunControllerLike {
  private state: "running" | "paused" | "stopped" | "terminated" = "running";
  private pauseGate: { promise: Promise<void>; release: () => void } | null = null;
  private readonly listeners = new Set<{ readonly pause: boolean; readonly listener: (k: RunControlKind) => void }>();
  readonly requestedAt: Partial<Record<RunControlKind, number>> = {};
  readonly appliedAt: Partial<Record<RunControlKind, number>> = {};
  readonly rows: { serialized: string; iteration: number }[] = [];
  readonly toolEnds: { spec: ToolEffectSpec; outcome: ToolEffectOutcome }[] = [];

  pause(): void {
    if (this.state !== "running") return;
    this.state = "paused";
    let release = (): void => undefined;
    const promise = new Promise<void>((r) => {
      release = r;
    });
    this.pauseGate = { promise, release };
    this.request("pause");
  }

  resume(): void {
    if (this.state !== "paused") return;
    this.state = "running";
    this.pauseGate?.release();
    this.pauseGate = null;
  }

  terminate(): void {
    if (this.state === "terminated") return;
    this.state = "terminated";
    this.pauseGate?.release();
    this.pauseGate = null;
    this.request("terminate");
  }

  stop(): void {
    if (this.state === "stopped" || this.state === "terminated") return;
    this.state = "stopped";
    this.pauseGate?.release();
    this.pauseGate = null;
    this.request("stop");
  }

  async checkpoint(): Promise<{ stop: true; terminate?: boolean } | undefined> {
    if (this.pauseGate) {
      this.appliedAt.pause ??= Date.now();
      await this.pauseGate.promise;
    }
    if (this.state === "terminated") return { stop: true, terminate: true };
    if (this.state === "stopped") {
      this.appliedAt.stop ??= Date.now();
      return { stop: true };
    }
    return undefined;
  }

  onInterruption(listener: (kind: RunControlKind) => void, opts?: { readonly pause?: boolean }): () => void {
    const pause = opts?.pause === true;
    const standing: RunControlKind | undefined =
      this.state === "terminated"
        ? "terminate"
        : this.state === "stopped"
          ? "stop"
          : pause && this.state === "paused"
            ? "pause"
            : undefined;
    if (standing !== undefined) {
      listener(standing);
      return () => undefined;
    }
    const entry = { pause, listener };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  onCheckpoint(serialized: string, iteration: number): void {
    this.rows.push({ serialized, iteration });
  }

  onToolEffectStart(): Promise<void> {
    return Promise.resolve();
  }

  onToolEffectEnd(spec: ToolEffectSpec, outcome: ToolEffectOutcome): Promise<void> {
    this.toolEnds.push({ spec, outcome });
    return Promise.resolve();
  }

  latency(kind: RunControlKind): number {
    return (this.appliedAt[kind] ?? Number.POSITIVE_INFINITY) - (this.requestedAt[kind] ?? 0);
  }

  private request(kind: RunControlKind): void {
    this.requestedAt[kind] = Date.now();
    for (const entry of [...this.listeners]) {
      if (kind === "pause" && !entry.pause) continue;
      this.listeners.delete(entry);
      entry.listener(kind);
    }
  }
}

const run = (kernel: ThoughtKernel, input: KernelInput, ctl: RunControllerLike) =>
  Effect.runPromise(
    runKernel(kernel, input, OPTIONS).pipe(
      withRunScope(rootContext("rt-control", "agent"), bindRun(runControllerSlot, ctl)),
      Effect.provide(TestLLMServiceLayer()),
    ) as Effect.Effect<KernelState, never, never>,
  );

const later = (ms: number, f: () => void): Effect.Effect<void> => Effect.sync(() => void setTimeout(f, ms));

/** One committed thought: the work a stop must keep. */
const commitThought = (state: KernelState, text: string): KernelState =>
  transitionState(state, {
    status: "thinking",
    iteration: state.iteration + 1,
    steps: [...state.steps, makeStep("thought", text)],
  });

/** A model call that never returns in time; `cut` records the interruption. */
const hangingCall = (cut: { at: number | null }): Effect.Effect<KernelState> =>
  Effect.sleep(HANG).pipe(
    Effect.zipRight(Effect.dieMessage("the hanging call was never cut")),
    Effect.onInterrupt(() => Effect.sync(() => void (cut.at = Date.now()))),
  );

describe("stop during a hanging model call", () => {
  it("applies in <500ms, exits through the stop exit with the last committed state, and resumes consistently", async () => {
    const ctl = new FakeController();
    const cut = { at: null as number | null };
    const kernel: ThoughtKernel = (state) =>
      state.iteration === 0
        ? Effect.succeed(commitThought(state, "committed: read the brief"))
        : later(100, () => ctl.stop()).pipe(Effect.zipRight(hangingCall(cut)));

    const started = Date.now();
    const stopped = await run(kernel, { task: "summarize the brief" }, ctl);

    expect(ctl.latency("stop")).toBeLessThan(LATENCY_BAR_MS);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(cut.at).not.toBeNull();
    expect(stopped.meta.terminatedBy).toBe("stop_requested");
    expect(stopped.steps.map((s) => s.content)).toEqual(["committed: read the brief"]);

    // The stop exit's own final row: the live committed state, one past.
    const last = ctl.rows[ctl.rows.length - 1]!;
    const live = deserializeKernelState(last.serialized);
    expect(last.iteration).toBe(live.iteration + 1);
    expect(live.iteration).toBe(1);
    expect(live.status).toBe("thinking");
    expect(live.steps.length).toBe(1);

    // Resume: the re-issued call sees the committed work and finishes.
    const seen: { iteration: number; steps: number }[] = [];
    const finishing: ThoughtKernel = (state) =>
      Effect.sync(() => {
        seen.push({ iteration: state.iteration, steps: state.steps.length });
        return transitionState(commitThought(state, "done"), { status: "done", output: "summary" });
      });
    const resumed = await run(finishing, { task: "summarize the brief", resumeState: live }, new FakeController());
    expect(seen[0]).toEqual({ iteration: 1, steps: 1 });
    expect(resumed.status).toBe("done");
    expect(resumed.output).toBe("summary");
    expect(resumed.steps.map((s) => s.content)).toEqual(["committed: read the brief", "done"]);
  });
});

describe("pause during a model call", () => {
  it("freezes in <500ms and re-issues the call after resume", async () => {
    const ctl = new FakeController();
    const cut = { at: null as number | null };
    let calls = 0;
    const kernel: ThoughtKernel = (state) => {
      calls++;
      if (calls === 1) {
        return later(100, () => {
          ctl.pause();
          setTimeout(() => ctl.resume(), 400);
        }).pipe(Effect.zipRight(hangingCall(cut)));
      }
      return Effect.succeed(transitionState(commitThought(state, "answer"), { status: "done", output: "answer" }));
    };

    const started = Date.now();
    const done = await run(kernel, { task: "answer" }, ctl);

    expect(ctl.latency("pause")).toBeLessThan(LATENCY_BAR_MS);
    expect(cut.at).not.toBeNull();
    expect(calls).toBe(2);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(done.status).toBe("done");
    expect(done.output).toBe("answer");
    // The cut call left nothing behind: the only step is the re-issued call's.
    expect(done.steps.map((s) => s.content)).toEqual(["answer"]);
  });
});

/** Tool service whose `slow-write` takes `ms` (interruptible, like any Effect-run tool). */
const slowTools = (ms: number, ran: { finished: boolean; executions?: number }): Option.Option<ToolServiceInstance> =>
  Option.some({
    execute: () =>
      Effect.sync(() => void (ran.executions = (ran.executions ?? 0) + 1)).pipe(
        Effect.zipRight(Effect.sleep(ms)),
        Effect.tap(() => Effect.sync(() => void (ran.finished = true))),
        Effect.as({ success: true, result: { ok: true } }),
      ),
    getTool: () => Effect.fail(new Error("no schema")),
    listTools: () => Effect.succeed([]),
  });

/** Kernel: iteration 0 asks for a tool (status acting); the act pass runs it; then done. */
const toolKernel = (tools: Option.Option<ToolServiceInstance>, onAct: () => void): ThoughtKernel => (state) => {
  if (state.status === "thinking" && state.iteration === 0) {
    return Effect.succeed(transitionState(state, { status: "acting", steps: [...state.steps, makeStep("thought", "write it")] }));
  }
  if (state.status === "acting") {
    return Effect.sync(onAct).pipe(
      Effect.zipRight(
        executeToolAndObserve(
          tools,
          { toolName: "slow-write", args: { path: "a.txt" } },
          {
            iteration: state.iteration,
            phase: "act",
            strategy: "react",
            state,
            callId: "call_1",
            effectId: mintToolEffectId("rt-control", state.iteration, 0),
          },
          { extractFactsLLM: false },
        ),
      ),
      Effect.map((r) =>
        transitionState(state, {
          status: "thinking",
          iteration: state.iteration + 1,
          steps: [...state.steps, makeStep("observation", r.content)],
        }),
      ),
    );
  }
  return Effect.succeed(transitionState(commitThought(state, "wrote a.txt"), { status: "done", output: "wrote a.txt" }));
};

describe("stop during a slow tool", () => {
  it("waits for the tool to return, keeps its result, then takes the stop exit at the boundary", async () => {
    const ctl = new FakeController();
    const ran = { finished: false, executions: 0 };
    const stopped = await run(toolKernel(slowTools(400, ran), () => void setTimeout(() => ctl.stop(), 100)), { task: "write a.txt" }, ctl);

    expect(ran.finished).toBe(true);
    expect(ran.executions).toBe(1);
    expect(ctl.toolEnds.map((e) => e.outcome.status)).toEqual(["succeeded"]);
    // The stop applied when the tool returned (~300ms after the request), not at once.
    expect(ctl.latency("stop")).toBeGreaterThanOrEqual(200);
    expect(stopped.meta.terminatedBy).toBe("stop_requested");
    // The finished tool's observation is committed, so a resume never calls it again.
    expect(stopped.steps.map((s) => s.type)).toEqual(["thought", "observation"]);
  });
});

describe("terminate during a slow tool", () => {
  it("cuts the tool in <500ms and records the effect as interrupted by terminate", async () => {
    const ctl = new FakeController();
    const ran = { finished: false };
    let fiber: Fiber.RuntimeFiber<KernelState, never> | undefined;
    let terminatedAt = 0;
    const kernel = toolKernel(slowTools(3000, ran), () =>
      void setTimeout(() => {
        // What the runtime does on terminate(): mark the controller, then interrupt the run's fiber.
        ctl.terminate();
        terminatedAt = Date.now();
        if (fiber !== undefined) void Effect.runPromise(Fiber.interrupt(fiber));
      }, 100),
    );
    fiber = Effect.runFork(
      runKernel(kernel, { task: "write a.txt" }, OPTIONS).pipe(
        withRunScope(rootContext("rt-control", "agent"), bindRun(runControllerSlot, ctl)),
        Effect.provide(TestLLMServiceLayer()),
      ) as Effect.Effect<KernelState, never, never>,
    );
    const exit = await Effect.runPromise(Fiber.await(fiber));

    expect(Exit.isInterrupted(exit)).toBe(true);
    expect(Date.now() - terminatedAt).toBeLessThan(LATENCY_BAR_MS);
    expect(ran.finished).toBe(false);
    expect(ctl.toolEnds.map((e) => [e.spec.toolName, e.outcome])).toEqual([["slow-write", { status: "interrupted", kind: "terminate" }]]);
  });
});

describe("pause during a slow tool", () => {
  it("lets the tool finish (one execution), then freezes until resume, and the run ends done", async () => {
    const ctl = new FakeController();
    const ran = { finished: false, executions: 0 };
    const kernel = toolKernel(slowTools(300, ran), () =>
      void setTimeout(() => {
        ctl.pause();
        setTimeout(() => ctl.resume(), 500);
      }, 50),
    );
    const done = await run(kernel, { task: "write a.txt" }, ctl);

    expect(ran.finished).toBe(true);
    expect(ran.executions).toBe(1);
    expect(ctl.toolEnds.map((e) => e.outcome.status)).toEqual(["succeeded"]);
    // The freeze took hold only after the tool finished (~300ms in), not at once.
    expect(ctl.latency("pause")).toBeGreaterThanOrEqual(200);
    expect(done.status).toBe("done");
    expect(done.output).toBe("wrote a.txt");
  });
});

describe("controllers without onInterruption", () => {
  it("keep pass-boundary control: the step runs to the end before the stop applies", async () => {
    let stopRequested = false;
    let calls = 0;
    const ctl: RunControllerLike = {
      checkpoint: () => Promise.resolve(stopRequested ? { stop: true as const } : undefined),
    };
    const kernel: ThoughtKernel = (state) => {
      calls++;
      return later(20, () => void (stopRequested = true)).pipe(
        Effect.zipRight(Effect.sleep("150 millis")),
        Effect.as(commitThought(state, `call ${calls}`)),
      );
    };
    const stopped = await run(kernel, { task: "t" }, ctl);
    expect(calls).toBe(1);
    expect(stopped.meta.terminatedBy).toBe("stop_requested");
    expect(stopped.steps.map((s) => s.content)).toEqual(["call 1"]);
  });
});

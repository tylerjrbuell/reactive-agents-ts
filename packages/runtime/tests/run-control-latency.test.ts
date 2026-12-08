// Run: bun test packages/runtime/tests/run-control-latency.test.ts --timeout 20000
/**
 * Run-control timeline + measured latency of RunHandle pause/stop/terminate.
 *
 * Pins (2026-12-01, realtime-run-control mission):
 *   1. The controller timestamps every control request and the moment it took
 *      effect (`RunControlRequested` / `RunControlApplied` with `latencyMs`),
 *      exactly once per request.
 *   2. `onInterruption()` — the primitive the kernel races its in-flight phase
 *      against — settles within one tick of the request.
 *   3. terminate() is real time: with a hanging LLM, a slowly streaming LLM
 *      and a slow tool, the stream ends `StreamCancelled` within
 *      TERMINATE_BOUND_MS, the in-flight call / tool fiber is interrupted, and
 *      the applied event's measured latency is inside the same bound.
 *   4. pause() mid model call freezes the run: no next step starts before
 *      resume(), and the applied event records when the freeze took hold.
 *
 * stop()/pause() still apply at the kernel's pass boundary (after the in-flight
 * model call or tool batch); making them interrupt mid-call needs the kernel to
 * race its phase against `onInterruption()` (reasoning-side, not in this file).
 */
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Schedule, Stream } from "effect";
import { ReactiveAgents } from "../src/builder.js";
import { RunController, type RunControlEvent } from "../src/run-controller.js";
import { LLMService, TestLLMService, type TestTurn, type StreamEvent } from "@reactive-agents/llm-provider";

/** Bound for terminate(): verb to `StreamCancelled`, and the applied event's latency. */
const TERMINATE_BOUND_MS = 500;

const applied = (events: readonly RunControlEvent[], kind: RunControlEvent["kind"]) =>
  events.filter((e): e is Extract<RunControlEvent, { _tag: "RunControlApplied" }> => e._tag === "RunControlApplied" && e.kind === kind);
const requested = (events: readonly RunControlEvent[], kind: RunControlEvent["kind"]) =>
  events.filter((e) => e._tag === "RunControlRequested" && e.kind === kind);

describe("RunController control timeline", () => {
  it("records a timestamped request and, at the checkpoint, the applied latency (stop)", async () => {
    const ctrl = new RunController(new AbortController());
    const before = Date.now();
    ctrl.stop();
    await new Promise((r) => setTimeout(r, 30));
    expect(await ctrl.checkpoint()).toEqual({ stop: true });

    const events = ctrl.controlEvents();
    expect(events.map((e) => e._tag)).toEqual(["RunControlRequested", "RunControlApplied"]);
    expect(requested(events, "stop")[0]).toMatchObject({ kind: "stop" });
    const app = applied(events, "stop")[0]!;
    expect(app.requestedAt).toBeGreaterThanOrEqual(before);
    expect(app.latencyMs).toBe(app.appliedAt - app.requestedAt);
    expect(app.latencyMs).toBeGreaterThanOrEqual(25);
  });

  it("applies pause when the checkpoint freezes, not when it resumes", async () => {
    const ctrl = new RunController(new AbortController());
    ctrl.pause();
    ctrl.pause(); // repeated verb: still one request
    const cp = ctrl.checkpoint();
    await Promise.resolve();
    expect(requested(ctrl.controlEvents(), "pause")).toHaveLength(1);
    expect(applied(ctrl.controlEvents(), "pause")).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 30));
    ctrl.resume();
    expect(await cp).toBeUndefined();
    expect(applied(ctrl.controlEvents(), "pause")[0]!.latencyMs).toBeLessThan(25);
  });

  it("records terminate once, whether the checkpoint or the producer sees it first", async () => {
    const ctrl = new RunController(new AbortController());
    ctrl.terminate();
    ctrl.markControlApplied("terminate");
    expect(await ctrl.checkpoint()).toEqual({ stop: true, terminate: true });
    ctrl.markControlApplied("terminate");
    expect(requested(ctrl.controlEvents(), "terminate")).toHaveLength(1);
    expect(applied(ctrl.controlEvents(), "terminate")).toHaveLength(1);
  });

  it("does not mark a kind applied that was never requested", () => {
    const ctrl = new RunController(new AbortController());
    ctrl.markControlApplied("terminate");
    expect(ctrl.controlEvents()).toEqual([]);
  });

  it("notifies listeners in order; a throwing listener never breaks the verb", async () => {
    const ctrl = new RunController(new AbortController());
    const seen: string[] = [];
    ctrl.onControl(() => {
      throw new TypeError("listener bug");
    });
    const off = ctrl.onControl((e) => seen.push(`${e._tag}:${e.kind}`));
    ctrl.stop();
    await ctrl.checkpoint();
    off();
    ctrl.terminate();
    expect(seen).toEqual(["RunControlRequested:stop", "RunControlApplied:stop"]);
    expect(ctrl.status()).toBe("terminated");
  });
});

/** Promise view of `onInterruption`, the way a test reads it. */
const interruption = (ctrl: RunController, opts?: { pause?: boolean }) =>
  new Promise<string>((resolve) => {
    ctrl.onInterruption(resolve, opts);
  });

describe("RunController.onInterruption()", () => {
  it("settles on stop and terminate within one tick of the request", async () => {
    for (const verb of ["stop", "terminate"] as const) {
      const ctrl = new RunController(new AbortController());
      const p = interruption(ctrl);
      // Time from the request, not from scheduling the timer: a loaded runner
      // can delay the timer itself (134ms seen in CI) without the controller
      // being slow to settle.
      let requestedAt = 0;
      setTimeout(() => {
        requestedAt = Date.now();
        if (verb === "stop") ctrl.stop();
        else ctrl.terminate();
      }, 20);
      expect(await p).toBe(verb);
      expect(Date.now() - requestedAt).toBeLessThan(100);
    }
  });

  it("settles on pause only when the caller opts in", async () => {
    const ctrl = new RunController(new AbortController());
    let plain: string | undefined;
    void interruption(ctrl).then((k) => (plain = k));
    const withPause = interruption(ctrl, { pause: true });
    ctrl.pause();
    expect(await withPause).toBe("pause");
    await Promise.resolve();
    expect(plain).toBeUndefined();
    ctrl.stop();
    await Promise.resolve();
    expect(plain).toBe("stop");
  });

  it("settles at once when the request is already standing; resume clears a pause", async () => {
    const ctrl = new RunController(new AbortController());
    ctrl.pause();
    expect(await interruption(ctrl, { pause: true })).toBe("pause");
    ctrl.resume();
    let after: string | undefined;
    void interruption(ctrl, { pause: true }).then((k) => (after = k));
    await new Promise((r) => setTimeout(r, 10));
    expect(after).toBeUndefined();
    ctrl.terminate();
    await Promise.resolve();
    expect(after).toBe("terminate");
  });

  it("an unsubscribed listener is never called", () => {
    const ctrl = new RunController(new AbortController());
    const seen: string[] = [];
    const off = ctrl.onInterruption((k) => seen.push(k));
    off();
    ctrl.stop();
    expect(seen).toEqual([]);
  });
});

// ─── Integration: real agent, hanging / slow-stream LLM, slow tool ───

type Probe = { released: number; interrupted: number };

/** TestLLMService wrapped to report whether the in-flight stream was cut. */
function probeLayer(scenario: TestTurn[], probe: Probe, slowTokens = 0): Layer.Layer<LLMService> {
  const base = TestLLMService(scenario);
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      stream: (req) =>
        base.stream(req).pipe(
          Effect.map((s) => {
            let natural = false;
            const slow: Stream.Stream<StreamEvent> = slowTokens > 0
              ? Stream.fromIterable(Array.from({ length: slowTokens }, (): StreamEvent => ({ type: "text_delta", text: "." }))).pipe(
                  Stream.schedule(Schedule.spaced("200 millis")),
                )
              : Stream.empty;
            return Stream.concat(slow, s).pipe(
              Stream.concat(Stream.drain(Stream.fromEffect(Effect.sync(() => { natural = true; })))),
              Stream.ensuring(Effect.sync(() => {
                probe.released++;
                if (!natural) probe.interrupted++;
              })),
            );
          }),
        ),
    }),
  );
}

function slowTool(state: { started: number; interrupted: number; finished: number; onStart: () => void }) {
  return {
    definition: {
      name: "slow-tool",
      description: "A tool that takes three seconds",
      parameters: [{ name: "input", type: "string" as const, description: "Input", required: true }],
      riskLevel: "low" as const,
      timeoutMs: 30_000,
      requiresApproval: false,
      source: "function" as const,
    },
    handler: (_args: Record<string, unknown>) =>
      Effect.sync(() => {
        state.started = Date.now();
        state.onStart();
      }).pipe(
        Effect.zipRight(Effect.sleep("3 seconds")),
        Effect.tap(() => Effect.sync(() => { state.finished++; })),
        Effect.onInterrupt(() => Effect.sync(() => { state.interrupted++; })),
        Effect.as("slow done"),
      ),
  };
}

const callSlowTool = (id: string): TestTurn => ({ toolCall: { id, name: "slow-tool", args: { input: id } } });

async function runAndControl(opts: {
  name: string;
  scenario: TestTurn[];
  slowTokens?: number;
  /** Fire the verb this long after the run starts, or after the slow tool starts. */
  fire: { afterMs: number } | { afterToolStartMs: number };
  verb: (h: { pause(): void; resume(): void; stop(): void; terminate(): void }) => void;
  resumeAfterMs?: number;
}) {
  const probe: Probe = { released: 0, interrupted: 0 };
  let t0 = 0;
  const tool = { started: 0, interrupted: 0, finished: 0, onStart: () => undefined as void };
  const agent = await ReactiveAgents.create()
    .withName(opts.name)
    .withTools({ tools: [slowTool(tool)] })
    .withReasoning()
    .withMaxIterations(6)
    .withReplayLLM(probeLayer(opts.scenario, probe, opts.slowTokens ?? 0))
    .build();
  const handle = agent.runStream("do the task");
  let resumedAt = 0;
  const fire = () => {
    t0 = Date.now();
    opts.verb(handle);
    if (opts.resumeAfterMs !== undefined) {
      setTimeout(() => {
        resumedAt = Date.now();
        handle.resume();
      }, opts.resumeAfterMs);
    }
  };
  if ("afterMs" in opts.fire) setTimeout(fire, opts.fire.afterMs);
  else {
    const wait = opts.fire.afterToolStartMs;
    tool.onStart = () => {
      if (t0 === 0) setTimeout(fire, wait);
    };
  }
  let terminalTag = "";
  let terminalAt = 0;
  for await (const ev of handle) {
    if (ev._tag === "StreamCompleted" || ev._tag === "StreamCancelled" || ev._tag === "StreamError") {
      terminalTag = ev._tag;
      terminalAt = Date.now();
    }
  }
  // No wait: StreamCancelled is held until the terminate took effect
  // (RunController.settledCancelReason), so the timeline is complete here.
  const events = handle.controlEvents();
  await agent.dispose();
  return { t0, terminalTag, terminalAt, probe, tool, events, resumedAt };
}

describe("RunHandle.terminate() is real time (measured)", () => {
  it("mid hanging model call: cancelled, call cut, applied within the bound", async () => {
    const r = await runAndControl({
      name: "terminate-hanging-llm",
      scenario: [{ ...callSlowTool("c1"), delayMs: 3_000 }, { text: "FINAL ANSWER: done" }],
      fire: { afterMs: 300 },
      verb: (h) => h.terminate(),
    });
    expect(r.terminalTag).toBe("StreamCancelled");
    expect(r.terminalAt - r.t0).toBeLessThan(TERMINATE_BOUND_MS);
    expect(r.probe.interrupted).toBe(1);
    expect(requested(r.events, "terminate")).toHaveLength(1);
    expect(applied(r.events, "terminate")[0]!.latencyMs).toBeLessThan(TERMINATE_BOUND_MS);
  }, 15_000);

  it("mid slowly streaming model call: cancelled, stream cut, applied within the bound", async () => {
    const r = await runAndControl({
      name: "terminate-slow-stream",
      scenario: [callSlowTool("c1"), { text: "FINAL ANSWER: done" }],
      slowTokens: 15,
      fire: { afterMs: 500 },
      verb: (h) => h.terminate(),
    });
    expect(r.terminalTag).toBe("StreamCancelled");
    expect(r.terminalAt - r.t0).toBeLessThan(TERMINATE_BOUND_MS);
    expect(r.probe.interrupted).toBe(1);
    expect(applied(r.events, "terminate")[0]!.latencyMs).toBeLessThan(TERMINATE_BOUND_MS);
  }, 15_000);

  it("mid slow tool: cancelled, tool fiber interrupted (never finished), applied within the bound", async () => {
    const r = await runAndControl({
      name: "terminate-slow-tool",
      scenario: [callSlowTool("c1"), callSlowTool("c2"), { text: "FINAL ANSWER: done" }],
      fire: { afterToolStartMs: 100 },
      verb: (h) => h.terminate(),
    });
    expect(r.terminalTag).toBe("StreamCancelled");
    expect(r.terminalAt - r.t0).toBeLessThan(TERMINATE_BOUND_MS);
    expect(r.tool.interrupted).toBe(1);
    expect(r.tool.finished).toBe(0);
    expect(applied(r.events, "terminate")[0]!.latencyMs).toBeLessThan(TERMINATE_BOUND_MS);
  }, 15_000);
});

describe("RunHandle stop()/pause() mid model call: the call is cut, a running tool is waited for", () => {
  it("pause() cuts the model call and freezes the run within the bound; after resume() the call is issued again", async () => {
    const r = await runAndControl({
      name: "pause-hanging-llm",
      // pause cuts the first (hanging) call. TestLLMService consumes a turn when a
      // call starts, so the re-issued call after resume() reads the second turn:
      // the tool turn is repeated so the run still calls the tool once and ends done.
      scenario: [{ ...callSlowTool("c1"), delayMs: 1_200 }, callSlowTool("c1"), { text: "FINAL ANSWER: done" }],
      fire: { afterMs: 200 },
      verb: (h) => h.pause(),
      resumeAfterMs: 1_000,
    });
    expect(r.terminalTag).toBe("StreamCompleted");
    expect(r.probe.interrupted).toBe(1);
    expect(requested(r.events, "pause")).toHaveLength(1);
    const app = applied(r.events, "pause")[0]!;
    // The freeze took hold mid model call, in real time, and before resume.
    expect(app.latencyMs).toBeLessThan(TERMINATE_BOUND_MS);
    expect(app.appliedAt).toBeLessThanOrEqual(r.resumedAt);
    // No step started while frozen: the tool ran once, after resume().
    expect(r.tool.started).toBeGreaterThanOrEqual(r.resumedAt);
    expect(r.tool.finished).toBe(1);
  }, 15_000);

  it("stop() mid call ends the run gracefully with a timestamped applied event", async () => {
    const r = await runAndControl({
      name: "stop-hanging-llm",
      scenario: [{ ...callSlowTool("c1"), delayMs: 1_200 }, { text: "FINAL ANSWER: done" }],
      fire: { afterMs: 200 },
      verb: (h) => h.stop(),
    });
    expect(r.terminalTag).toBe("StreamCompleted");
    expect(r.tool.started).toBe(0);
    const app = applied(r.events, "stop")[0]!;
    expect(app.appliedAt).toBeGreaterThanOrEqual(app.requestedAt);
    expect(app.appliedAt).toBeLessThanOrEqual(r.terminalAt);
  }, 15_000);
});

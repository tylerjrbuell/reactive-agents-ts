// Run: bun run repo test packages/runtime/tests/stream-consumer-close-stops-producer.test.ts
/**
 * The stream producer (the run) is owned by its stream (09 §6.3, design spec
 * 2026-12-17-one-terminal-outcome §3.2, tests T3 / T4 / T4b).
 *
 * `executeStream` forks the run into the stream's own scope, so closing the
 * stream for any reason interrupts the run, and a natural end waits for the
 * run's tail (the `AgentStreamCompleted` publish, the run-terminal settle and
 * the active-run release) before the stream ends.
 *
 * - T3: a caller with NO run controller that stops consuming stops the run: no
 *   further provider call. Red while the producer was a detached fork.
 * - T4: a natural end delivers `StreamCompleted` first, then the stream ends
 *   only after the tail ran (a slow `AgentStreamCompleted` subscriber holds the
 *   tail open so the order is observable).
 * - T4b: a durable consumer that stops right after `StreamCompleted` closes the
 *   stream mid-tail; the finished run gets no terminate cleanup (no
 *   `ExecutionCancelled`, no `markControlApplied("terminate")`, durable status
 *   stays `completed`) and its tail still completes.
 * - A controller aborted before the stream starts still gets the cut cleanup
 *   (active-run release, one `ExecutionCancelled`, durable row `stopped`).
 * - A `runStream` consumer that breaks mid-run without `terminate()` still
 *   records `RunControlApplied` (terminate), on the timeline and the bus.
 * - onRunId still fires before the first stream event reaches the consumer
 *   (the run now starts when the stream is consumed).
 *
 * Zero tokens: scripted test provider. The provider-call counter wraps
 * `TestLLMService` (same pattern as stream-terminate-no-further-calls.test.ts).
 */
import { describe, it, expect, afterAll } from "bun:test";
import { Effect, Fiber, Layer, Stream } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus, type AgentId, type TaskId } from "@reactive-agents/core";
import { LLMService, TestLLMService, type TestTurn } from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../src/builder.js";
import { ExecutionEngine } from "../src/execution-engine.js";
import { RunController } from "../src/run-controller.js";
import { makeActiveRuns } from "../src/engine/active-runs.js";
import { makeSteerableRuns } from "../src/engine/steerable-runs.js";
import type { ExecuteStreamOptions } from "../src/engine/execute-stream.js";
import type { AgentStreamEvent } from "../src/stream-types.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const tmpDirs: string[] = [];
const freshDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "ra-stream-owned-"));
  tmpDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function countingLayer(scenario: TestTurn[], counter: { count: number }): Layer.Layer<LLMService> {
  const base = TestLLMService(scenario);
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: (request) => {
        counter.count++;
        return base.complete(request);
      },
      stream: (request) => {
        counter.count++;
        return base.stream(request);
      },
    }),
  );
}

const probeTool = {
  definition: {
    name: "probe-noop",
    description: "Returns ok.",
    parameters: [{ name: "input", type: "string" as const, description: "Input", required: true }],
    riskLevel: "low" as const,
    requiresApproval: false,
    timeoutMs: 5_000,
    source: "function" as const,
  },
  handler: () => Effect.succeed("ok"),
};

// One tool call per iteration, each scripted call taking 40ms, so a run that
// keeps going after its consumer left makes several more calls inside 500ms.
const SCENARIO_LENGTH = 30;
const toolScenario = (): TestTurn[] =>
  Array.from({ length: SCENARIO_LENGTH }, (_, i) => ({
    toolCall: { id: `t${i}`, name: "probe-noop", args: { input: `step-${i}` } },
    delayMs: 40,
  }));

const makeTask = (name: string) => ({
  id: `${name}-${Date.now()}` as TaskId,
  agentId: name as AgentId,
  type: "query" as const,
  input: { question: "Call probe-noop once per step until told to stop." },
  priority: "medium" as const,
  status: "pending" as const,
  metadata: { tags: [] },
  createdAt: new Date(),
});

type Agent = Awaited<ReturnType<ReturnType<typeof ReactiveAgents.create>["build"]>>;

const openStream = (agent: Agent, task: ReturnType<typeof makeTask>, options?: ExecuteStreamOptions) =>
  agent.runtime.runPromise(Effect.flatMap(ExecutionEngine, (engine) => engine.executeStream(task, options)));

/**
 * A slow `AgentStreamCompleted` subscriber for `taskId`: `publish` awaits its
 * handlers, so this holds the producer inside its tail for `holdMs`.
 */
const holdTail = (agent: Agent, taskId: string, log: string[], holdMs: number) => {
  const tail = { done: false };
  return agent.runtime
    .runPromise(
      Effect.flatMap(EventBus, (eb) =>
        eb.on("AgentStreamCompleted", (event) =>
          String(event.taskId) !== taskId
            ? Effect.void
            : Effect.sleep(`${holdMs} millis`).pipe(
                Effect.zipRight(
                  Effect.sync(() => {
                    tail.done = true;
                    log.push("tail-done");
                  }),
                ),
              ),
        ),
      ),
    )
    .then(() => tail);
};

const watchCancelled = (agent: Agent, taskId: string) => {
  const cancelled: string[] = [];
  return agent.runtime
    .runPromise(
      Effect.flatMap(EventBus, (eb) =>
        eb.on("ExecutionCancelled", (event) =>
          Effect.sync(() => {
            if (String(event.taskId) === taskId) cancelled.push(String(event.taskId));
          }),
        ),
      ),
    )
    .then(() => cancelled);
};

const durableAgent = (name: string) =>
  ReactiveAgents.create()
    .withName(name)
    .withProvider("test")
    .withModel("test-model")
    .withDurableRuns({ dir: freshDir() })
    .withTestScenario([{ text: "FINAL ANSWER: done" }])
    .build();

describe("the stream owns its producer (09 §6.3)", () => {
  it("T3: a consumer with no run controller that stops consuming stops the run (no further provider call)", async () => {
    const counter = { count: 0 };
    const agent = await ReactiveAgents.create()
      .withName("t3-consumer-close")
      .withTools({ tools: [probeTool] })
      .withReplayLLM(countingLayer(toolScenario(), counter))
      .build();
    try {
      const stream = await openStream(agent, makeTask("t3-consumer-close"), { density: "full" });
      let firstToolDone: () => void = () => undefined;
      const firstTool = new Promise<void>((resolve) => {
        firstToolDone = resolve;
      });
      const consumer = agent.runtime.runFork(
        Stream.runForEach(stream, (event) =>
          Effect.sync(() => {
            if (event._tag === "ToolCallCompleted") firstToolDone();
          }),
        ),
      );
      await firstTool;
      await Effect.runPromise(Fiber.interrupt(consumer));

      // Non-vacuity: the run was mid-flight when its consumer left.
      const atClose = counter.count;
      expect(atClose).toBeGreaterThan(0);
      expect(atClose).toBeLessThan(SCENARIO_LENGTH);

      await sleep(500);
      expect(counter.count).toBe(atClose);
    } finally {
      await agent.dispose();
    }
  }, 20_000);

  it("T4: a natural end delivers StreamCompleted, then runs the producer tail before the stream ends", async () => {
    const agent = await durableAgent("t4-natural-end");
    try {
      const task = makeTask("t4-natural-end");
      const log: string[] = [];
      const tail = await holdTail(agent, String(task.id), log, 300);
      const activeRuns = makeActiveRuns();
      const steerableRuns = makeSteerableRuns();
      const controller = new RunController(new AbortController());
      const stream = await openStream(agent, task, { runController: controller, activeRuns, steerableRuns });

      const registered: { active: number; steerable: number } = { active: 0, steerable: 0 };
      await agent.runtime.runPromise(
        Stream.runForEach(stream, (event) =>
          Effect.sync(() => {
            if (event._tag !== "StreamCompleted") return;
            log.push("StreamCompleted");
            registered.active = activeRuns.ids().length;
            registered.steerable = steerableRuns.ids().length;
          }),
        ),
      );
      log.push("stream-end");
      const atEnd = { active: activeRuns.ids().length, steerable: steerableRuns.ids().length };

      // The terminal event is not held back by the tail; the stream end is.
      expect(log).toEqual(["StreamCompleted", "tail-done", "stream-end"]);
      expect(tail.done).toBe(true);
      // Non-vacuity: the run was registered when StreamCompleted arrived, released by the stream end.
      expect(registered).toEqual({ active: 1, steerable: 2 });
      expect(atEnd).toEqual({ active: 0, steerable: 0 });
    } finally {
      await agent.dispose();
    }
  }, 20_000);

  it("T4b: a durable consumer that stops right after StreamCompleted fires no terminate cleanup, and the tail completes", async () => {
    const agent = await durableAgent("t4b-break-after-completed");
    try {
      const task = makeTask("t4b-break-after-completed");
      const log: string[] = [];
      const tail = await holdTail(agent, String(task.id), log, 300);
      const cancelled = await watchCancelled(agent, String(task.id));
      const activeRuns = makeActiveRuns();
      const controller = new RunController(new AbortController());
      const applied: string[] = [];
      const markControlApplied = controller.markControlApplied.bind(controller);
      controller.markControlApplied = (kind) => {
        applied.push(kind);
        markControlApplied(kind);
      };
      const stream = await openStream(agent, task, { runController: controller, activeRuns });

      // The consumer `break`s: the stream ends right after StreamCompleted, closing its scope mid-tail.
      const seen: AgentStreamEvent[] = [];
      await agent.runtime.runPromise(
        Stream.runForEach(
          stream.pipe(Stream.takeUntil((event) => event._tag === "StreamCompleted")),
          (event) => Effect.sync(() => { seen.push(event); }),
        ),
      );
      const completed = seen.find((e) => e._tag === "StreamCompleted");
      expect(completed?._tag).toBe("StreamCompleted");

      // The tail completes (bounded wait: the producer may finish it after the consumer left).
      for (let i = 0; i < 20 && !tail.done; i++) await sleep(50);
      expect(tail.done).toBe(true);
      expect(activeRuns.ids()).toEqual([]);

      // No terminate cleanup on a run that already finished.
      expect(applied).not.toContain("terminate");
      expect(cancelled).toEqual([]);
      const runId = completed?._tag === "StreamCompleted" ? completed.runId : undefined;
      expect(runId).toBeDefined();
      const row = (await agent.listRuns()).find((r) => r.runId === runId);
      expect(row?.status).toBe("completed");
    } finally {
      await agent.dispose();
    }
  }, 20_000);

  it("an already-aborted controller cuts the producer before it starts; the run is still cleaned up", async () => {
    // The fiber starts uninterruptible so its interrupt cleanup is in place
    // before the pending interrupt lands (the detached listener used to do it).
    const agent = await durableAgent("probe-pre-aborted");
    try {
      const task = makeTask("probe-pre-aborted");
      const cancelled = await watchCancelled(agent, String(task.id));
      const activeRuns = makeActiveRuns();
      const steerableRuns = makeSteerableRuns();
      const ac = new AbortController();
      const controller = new RunController(ac);
      let runId: string | undefined;
      controller.terminate();
      const stream = await openStream(agent, task, { runController: controller, activeRuns, steerableRuns, onRunId: (id) => { runId = id; } });
      agent.runtime.runFork(Stream.runDrain(stream));
      await sleep(300);
      const row = (await agent.listRuns()).find((r) => r.runId === runId);
      expect({ active: activeRuns.ids(), steerable: steerableRuns.ids(), cancelled: cancelled.length, status: row?.status }).toEqual({ active: [], steerable: [], cancelled: 1, status: "stopped" });
    } finally {
      await agent.dispose();
    }
  }, 20_000);

  it("a runStream abandoned mid-run without terminate() still records an applied terminate", async () => {
    // The generator's finally calls terminate() for an abandoned run; it must
    // land while the producer's abort listener is attached, so the request is
    // open when the interrupt cleanup marks it applied (else only Requested).
    const counter = { count: 0 };
    const agent = await ReactiveAgents.create()
      .withName("abandon-records-terminate")
      .withTools({ tools: [probeTool] })
      .withReplayLLM(countingLayer(toolScenario(), counter))
      .build();
    try {
      const taskId = `abandon-records-terminate-${Date.now()}`;
      const busApplied: string[] = [];
      await agent.runtime.runPromise(
        Effect.flatMap(EventBus, (eb) =>
          eb.on("RunControlApplied", (event) =>
            Effect.sync(() => {
              if (String(event.taskId) === taskId) busApplied.push(event.kind);
            }),
          ),
        ),
      );
      const handle = agent.runStream("Call probe-noop once per step until told to stop.", { density: "full", taskId });
      const seen: string[] = [];
      for await (const event of handle) {
        seen.push(event._tag);
        if (seen.length === 2) break;
      }
      // Non-vacuity: the run was mid-flight (no terminal event seen) when the consumer left.
      expect(seen.filter((tag) => tag === "StreamCompleted" || tag === "StreamError" || tag === "StreamCancelled")).toEqual([]);
      expect(counter.count).toBeLessThan(SCENARIO_LENGTH);

      await sleep(300);
      const timeline = handle.controlEvents().map((e) => `${e._tag}:${e.kind}`);
      expect(timeline).toEqual(["RunControlRequested:terminate", "RunControlApplied:terminate"]);
      expect(busApplied).toEqual(["terminate"]);
    } finally {
      await agent.dispose();
    }
  }, 20_000);

  it("onRunId fires before the first stream event reaches the consumer", async () => {
    const agent = await durableAgent("onrunid-order");
    try {
      const log: string[] = [];
      for await (const event of agent.runStream("say done", { onRunId: (id) => log.push(`runId:${id.length > 0}`) })) {
        log.push(event._tag);
      }
      expect(log[0]).toBe("runId:true");
      expect(log.filter((entry) => entry.startsWith("runId:"))).toHaveLength(1);
      expect(log).toContain("StreamCompleted");
    } finally {
      await agent.dispose();
    }
  }, 20_000);
});

// Run: bun run repo test packages/runtime/tests/agent-stream-cancel.test.ts
//
// Regression tests for AgentStream.toSSE and AgentStream.toReadableStream
// cancellation cleanup: cancelling the returned ReadableStream must invoke
// iterator.return() immediately on the underlying AsyncIterator so an active
// agent.runStream() unwinds its finally block -> controller.terminate() and
// publishes a terminal AgentAborted bus event instead of leaking the producer.
import { describe, expect, it } from "bun:test";
import type { AgentEvent } from "@reactive-agents/core";
import { AgentStream, ReactiveAgents, type AgentStreamEvent } from "../src/index.js";

type Agent = Awaited<ReturnType<ReturnType<typeof ReactiveAgents.create>["build"]>>;

const build = (turns: unknown[]): Promise<Agent> =>
  ReactiveAgents.create()
    .withName("stream-cancel-cleanup")
    .withProvider("test")
    .withModel("test")
    .withTestScenario(turns as never)
    .withMaxIterations(3)
    .build();

const recordBus = async (
  agent: Agent,
): Promise<{ started: string[]; aborted: AgentEvent[]; completed: AgentEvent[] }> => {
  const started: string[] = [];
  const aborted: AgentEvent[] = [];
  const completed: AgentEvent[] = [];
  await agent.subscribe((e: AgentEvent) => {
    if (e._tag === "AgentStreamStarted") started.push(String(e.taskId));
    if (e._tag === "AgentAborted") aborted.push(e);
    if (e._tag === "AgentCompleted") completed.push(e);
  });
  return { started, aborted, completed };
};

const settle = (ms = 150): Promise<void> => new Promise((r) => setTimeout(r, ms));

const taskIdOf = (e: AgentEvent): string => ("taskId" in e ? String(e.taskId) : "");

function makeTrackedIterable(): {
  iterable: AsyncIterable<AgentStreamEvent>;
  getReturnCalls: () => number;
} {
  let returnCalls = 0;
  let emitted = 0;
  const iterable: AsyncIterable<AgentStreamEvent> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          emitted += 1;
          if (emitted === 1) {
            return { value: { _tag: "TextDelta", text: "chunk-1" }, done: false };
          }
          // Subsequent items would stall unless cancelled.
          await new Promise<void>(() => {});
          return { value: undefined as never, done: true };
        },
        async return() {
          returnCalls += 1;
          return { value: undefined, done: true };
        },
      };
    },
  };
  return { iterable, getReturnCalls: () => returnCalls };
}

describe("AgentStream cancellation cleanup", () => {
  it("toSSE invokes iterator.return() immediately on reader.cancel()", async () => {
    const { iterable, getReturnCalls } = makeTrackedIterable();
    const res = AgentStream.toSSE(iterable);
    const reader = res.body!.getReader();

    const first = await reader.read();
    expect(first.done).toBe(false);
    const decoded = new TextDecoder().decode(first.value);
    expect(decoded).toContain('"TextDelta"');
    expect(decoded).toContain('"chunk-1"');
    expect(getReturnCalls()).toBe(0);

    await reader.cancel();
    expect(getReturnCalls()).toBe(1);
  }, 15000);

  it("toReadableStream invokes iterator.return() immediately on reader.cancel()", async () => {
    const { iterable, getReturnCalls } = makeTrackedIterable();
    const readable = AgentStream.toReadableStream(iterable);
    const reader = readable.getReader();

    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ _tag: "TextDelta", text: "chunk-1" });
    expect(getReturnCalls()).toBe(0);

    await reader.cancel();
    expect(getReturnCalls()).toBe(1);
  }, 15000);

  it("toSSE preserves normal StreamCompleted closure and error-frame handling", async () => {
    async function* completing(): AsyncGenerator<AgentStreamEvent> {
      yield { _tag: "TextDelta", text: "hi" };
      yield {
        _tag: "StreamCompleted",
        output: "hi",
        metadata: { duration: 1, cost: 0, tokensUsed: 1, stepsCount: 1 },
      };
    }

    const okRes = AgentStream.toSSE(completing());
    const okText = await okRes.text();
    expect(okText).toContain('data: {"_tag":"TextDelta","text":"hi"}\n\n');
    expect(okText).toContain('"StreamCompleted"');

    async function* failing(): AsyncGenerator<AgentStreamEvent> {
      yield { _tag: "TextDelta", text: "before-fail" };
      throw "synthetic-stream-failure";
    }

    const errRes = AgentStream.toSSE(failing());
    const errText = await errRes.text();
    expect(errText).toContain('"before-fail"');
    expect(errText).toContain('"StreamError"');
    expect(errText).toContain("synthetic-stream-failure");
  }, 15000);

  it("toReadableStream preserves StreamCompleted closure and closes cleanly on iterator failure", async () => {
    async function* completing(): AsyncGenerator<AgentStreamEvent> {
      yield { _tag: "TextDelta", text: "ok" };
      yield {
        _tag: "StreamCompleted",
        output: "ok",
        metadata: { duration: 1, cost: 0, tokensUsed: 1, stepsCount: 1 },
      };
    }

    const events: AgentStreamEvent[] = [];
    const reader = AgentStream.toReadableStream(completing()).getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      events.push(value);
    }
    expect(events.map((e) => e._tag)).toEqual(["TextDelta", "StreamCompleted"]);

    async function* failing(): AsyncGenerator<AgentStreamEvent> {
      yield { _tag: "TextDelta", text: "partial" };
      throw "synthetic-readable-failure";
    }

    const errEvents: AgentStreamEvent[] = [];
    const errReader = AgentStream.toReadableStream(failing()).getReader();
    while (true) {
      const { value, done } = await errReader.read();
      if (done) break;
      errEvents.push(value);
    }
    expect(errEvents.map((e) => e._tag)).toEqual(["TextDelta"]);
  }, 15000);

  it("end-to-end: cancelling AgentStream.toSSE(agent.runStream()) terminates producer and emits AgentAborted", async () => {
    const agent = await build([{ text: "FINAL ANSWER: slow.", delayMs: 3000 }]);
    try {
      const { started, aborted, completed } = await recordBus(agent);
      const res = AgentStream.toSSE(agent.runStream("slow sse task"));
      const reader = res.body!.getReader();

      const first = await reader.read();
      expect(first.done).toBe(false);
      const cancelStart = Date.now();
      await reader.cancel();
      const cancelElapsedMs = Date.now() - cancelStart;

      await settle();
      expect(cancelElapsedMs).toBeLessThan(1000);
      expect(started.length).toBe(1);
      expect(aborted.length).toBe(1);
      expect(taskIdOf(aborted[0]!)).toBe(started[0]!);
      expect(completed.filter((e) => taskIdOf(e) === started[0]).length).toBe(0);
    } finally {
      await agent.dispose();
    }
  }, 20000);

  it("end-to-end: cancelling AgentStream.toReadableStream(agent.runStream()) terminates producer and emits AgentAborted", async () => {
    const agent = await build([{ text: "FINAL ANSWER: slow.", delayMs: 3000 }]);
    try {
      const { started, aborted, completed } = await recordBus(agent);
      const readable = AgentStream.toReadableStream(agent.runStream("slow readable task"));
      const reader = readable.getReader();

      const first = await reader.read();
      expect(first.done).toBe(false);
      const cancelStart = Date.now();
      await reader.cancel();
      const cancelElapsedMs = Date.now() - cancelStart;

      await settle();
      expect(cancelElapsedMs).toBeLessThan(1000);
      expect(started.length).toBe(1);
      expect(aborted.length).toBe(1);
      expect(taskIdOf(aborted[0]!)).toBe(started[0]!);
      expect(completed.filter((e) => taskIdOf(e) === started[0]).length).toBe(0);
    } finally {
      await agent.dispose();
    }
  }, 20000);
});

import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref } from "effect";
import { EventBus, type AgentEvent } from "@reactive-agents/core";
import { emitLLMExchange, THINKING_EMIT_MAX } from "./diagnostics.js";
import { makeThinkingStreamEmitter } from "./emit-thinking.js";

const recordingBus = (sink: Ref.Ref<readonly AgentEvent[]>) =>
  Layer.succeed(EventBus, {
    publish: (event: AgentEvent) => Ref.update(sink, (prev) => [...prev, event]),
    on: () => Effect.succeed(() => {}),
    subscribe: () => Effect.succeed(() => {}),
  });

const run = (thinking: string | undefined, thinkingAlreadyEmitted?: boolean) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sink = yield* Ref.make<readonly AgentEvent[]>([]);
      yield* emitLLMExchange({
        taskId: "task-1",
        iteration: 2,
        provider: "ollama",
        model: "qwen3",
        requestKind: "stream",
        messages: [{ role: "user", content: "hi" }],
        response: {
          content: "ok",
          ...(thinking !== undefined ? { thinking } : {}),
          ...(thinkingAlreadyEmitted === true ? { thinkingAlreadyEmitted: true } : {}),
        },
      }).pipe(Effect.provide(recordingBus(sink)));
      const all = yield* Ref.get(sink);
      return all.flatMap((e) => (e._tag === "ThinkingEmitted" ? [e] : []));
    }),
  );

describe("emitLLMExchange -> ThinkingEmitted", () => {
  it("publishes exactly one event with readable content", async () => {
    const ev = await run("step one, step two");
    expect(ev).toHaveLength(1);
    expect(ev[0]!.content).toBe("step one, step two");
    expect(ev[0]!.taskId).toBe("task-1");
    expect(ev[0]!.iteration).toBe(2);
    expect(ev[0]!.truncated).toBeUndefined();
  });

  it("publishes nothing for absent or blank thinking", async () => {
    expect(await run(undefined)).toHaveLength(0);
    expect(await run("  \n ")).toHaveLength(0);
  });

  it("caps at 12000 chars and flags truncated", async () => {
    const ev = await run("x".repeat(THINKING_EMIT_MAX + 500));
    expect(ev).toHaveLength(1);
    expect(ev[0]!.content.length).toBe(12_000);
    expect(ev[0]!.truncated).toBe(true);
  });

  it("skips duplicate ThinkingEmitted when thinkingAlreadyEmitted is true", async () => {
    expect(await run("already streamed live", true)).toHaveLength(0);
  });
});

describe("makeThinkingStreamEmitter -> live throttled ThinkingEmitted", () => {
  it("emits first non-empty chunk promptly, batches by 250ms/200-char throttle, and flushes tail", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const sink = yield* Ref.make<readonly AgentEvent[]>([]);
        let clock = 1000;
        const emitter = yield* makeThinkingStreamEmitter({
          taskId: "task-stream",
          iteration: 1,
          now: () => clock,
          flushIntervalMs: 250,
          flushChars: 200,
        }).pipe(Effect.provide(recordingBus(sink)));

        // Leading whitespace is buffered without emitting
        yield* emitter.push("   ");
        expect((yield* Ref.get(sink)).length).toBe(0);

        // First non-empty delta emits immediately (clears Loading model)
        yield* emitter.push("Hello");
        expect((yield* Ref.get(sink)).length).toBe(1);

        // Small deltas within 250ms and <200 chars are buffered
        clock += 50;
        yield* emitter.push(" world");
        clock += 50;
        yield* emitter.push("!");
        expect((yield* Ref.get(sink)).length).toBe(1);

        // Elapsed >= 250ms triggers flush
        clock += 200;
        yield* emitter.push(" next");
        expect((yield* Ref.get(sink)).length).toBe(2);

        // Buffer >= 200 chars triggers flush even within 250ms
        clock += 10;
        yield* emitter.push("a".repeat(210));
        expect((yield* Ref.get(sink)).length).toBe(3);

        // Trailing small delta flushed at stream end
        clock += 10;
        yield* emitter.push(" tail");
        expect((yield* Ref.get(sink)).length).toBe(3);
        yield* emitter.flush();
        expect(yield* emitter.hasEmitted()).toBe(true);

        const all = yield* Ref.get(sink);
        return all.flatMap((e) => (e._tag === "ThinkingEmitted" ? [e] : []));
      }),
    );

    expect(events).toHaveLength(4);
    expect(events.map((e) => e.content).join("")).toBe(`   Hello world! next${"a".repeat(210)} tail`);
    expect(events.every((e) => e.truncated === undefined)).toBe(true);
  });

  it("caps total streamed chars at maxChars and sets truncated on the capping chunk", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const sink = yield* Ref.make<readonly AgentEvent[]>([]);
        const emitter = yield* makeThinkingStreamEmitter({
          taskId: "task-cap",
          iteration: 0,
          now: () => 1000,
          flushChars: 10,
          maxChars: 25,
        }).pipe(Effect.provide(recordingBus(sink)));

        yield* emitter.push("0123456789");
        yield* emitter.push("abcdefghij");
        yield* emitter.push("0123456789"); // overflows 25 -> truncated at 5 chars
        yield* emitter.push("ignored after cap");
        yield* emitter.flush();

        const all = yield* Ref.get(sink);
        return all.flatMap((e) => (e._tag === "ThinkingEmitted" ? [e] : []));
      }),
    );

    expect(events.map((e) => e.content).join("")).toBe("0123456789abcdefghij01234");
    expect(events.at(-1)?.truncated).toBe(true);
  });
});

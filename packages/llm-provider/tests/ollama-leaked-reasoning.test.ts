// Run: bun test packages/llm-provider/tests/ollama-leaked-reasoning.test.ts --timeout 15000
//
// Thinking switched off, model still reasons (seam: src/thinking/leaked-reasoning.ts).
// Recorded shape (qwen3:4b via Ollama, think:false, 2026-12-02 final-turn-thinking
// A/B, rw-2 / rw-9): `message.thinking` empty, output tokens equal to the
// thinking-on arm, and the reasoning at the START of `message.content`, closed
// by a bare `</think>` line with no opening tag. These pins hold that:
//   - the leading block leaves the answer and lands in `thinking`, for
//     complete() and stream() (chunk splits included), and completeStructured()
//     (the JSON after the block parses);
//   - a normal answer that mentions `</think>` mid-sentence is untouched;
//   - `resolvedParams.thinkingSuppressed` reports what was observed.

import { describe, it, expect, mock, afterAll } from "bun:test";
import { Effect, FiberRef, Layer, Schema, Stream } from "effect";
import {
  makeLeadingReasoningSplitter,
  splitLeadingReasoning,
  thinkingOffOutcome,
} from "../src/thinking/leaked-reasoning.js";

// Recorded content shapes (trimmed from the rw-2 trace).
const BARE_CLOSE =
  "Okay, let's see. The user wants me to analyze the sales data.\n\nThe task is done. The assistant should confirm that the analysis is written correctly.\n</think>\n\nThe analysis has been completed and written to `analysis.md`.";
const OPENED =
  "<think>\nOkay, let's see. The user wants prices for BTC.\n</think>\n\nThe task was completed: prices.md is written.";
const LITERAL_MID_SENTENCE =
  "Reasoning models close their scratchpad with the </think> tag, and the answer follows it.\nThat is all.";
const ANSWER = "The analysis has been completed and written to `analysis.md`.";

describe("splitLeadingReasoning (seam)", () => {
  it("bare close: moves the leading block to thinking", () => {
    const r = splitLeadingReasoning(BARE_CLOSE);
    expect(r.answer).toBe(ANSWER);
    expect(r.thinking).toStartWith("Okay, let's see.");
    expect(r.thinking).toEndWith("written correctly.");
  });

  it("opened form: moves <think>...</think> to thinking", () => {
    const r = splitLeadingReasoning(OPENED);
    expect(r.answer).toBe("The task was completed: prices.md is written.");
    expect(r.thinking).toBe("Okay, let's see. The user wants prices for BTC.");
  });

  it("a literal </think> mid-sentence is NOT a reasoning block", () => {
    const r = splitLeadingReasoning(LITERAL_MID_SENTENCE);
    expect(r.answer).toBe(LITERAL_MID_SENTENCE);
    expect(r.thinking).toBeUndefined();
  });

  it("a plain answer passes through unchanged", () => {
    expect(splitLeadingReasoning("4")).toEqual({ answer: "4" });
  });

  it("an unclosed opened block is all reasoning", () => {
    expect(splitLeadingReasoning("<think>still going")).toEqual({ answer: "", thinking: "still going" });
  });

  it("streaming: same split for any chunking, tag split across chunks", () => {
    for (const text of [BARE_CLOSE, OPENED, LITERAL_MID_SENTENCE]) {
      const whole = splitLeadingReasoning(text);
      for (const size of [1, 3, 7, 50]) {
        const s = makeLeadingReasoningSplitter();
        let answer = "";
        let thinking = "";
        for (let i = 0; i < text.length; i += size) {
          const part = s.push(text.slice(i, i + size));
          answer += part.text ?? "";
          thinking += part.thinking ?? "";
        }
        const last = s.finish();
        answer += last.text ?? "";
        thinking += last.thinking ?? "";
        expect(answer).toBe(whole.answer);
        expect(thinking).toBe(whole.thinking ?? "");
      }
    }
  });

  it("streaming: after the block is decided, answer text is released live", () => {
    const s = makeLeadingReasoningSplitter();
    expect(s.push("Okay.\n</thi")).toEqual({});
    expect(s.push("nk>\n\nAns")).toEqual({ thinking: "Okay.", text: "Ans" });
    expect(s.push("wer")).toEqual({ text: "wer" });
    expect(s.finish()).toEqual({});
    expect(s.recovered()).toBe(true);
  });

  it("thinkingOffOutcome: only for think:false; truncation without reasoning is unknown", () => {
    expect(thinkingOffOutcome(undefined, true, false)).toBeUndefined();
    expect(thinkingOffOutcome(true, true, false)).toBeUndefined();
    expect(thinkingOffOutcome(false, true, false)).toBe(false);
    expect(thinkingOffOutcome(false, true, true)).toBe(false);
    expect(thinkingOffOutcome(false, false, false)).toBe(true);
    expect(thinkingOffOutcome(false, false, true)).toBeUndefined();
  });
});

// ─── Provider wiring (mocked Ollama SDK) ───
const realOllamaModule = { ...(await import("ollama")) };
afterAll(() => {
  mock.module("ollama", () => realOllamaModule);
});

type MockChunk = Record<string, unknown>;
let streamChunks: MockChunk[] = [];
let completeContent = "";
const chatCalls: Array<Record<string, unknown>> = [];

mock.module("ollama", () => ({
  Ollama: class MockOllama {
    constructor(_opts?: { host?: string; fetch?: typeof fetch }) {}
    chat = async (opts: Record<string, unknown>) => {
      chatCalls.push(opts);
      if (opts.stream === true) {
        return {
          abort: () => {},
          [Symbol.asyncIterator]: async function* () {
            for (const c of streamChunks) yield c;
          },
        };
      }
      return {
        done: true,
        done_reason: "stop",
        message: { role: "assistant", content: completeContent },
        prompt_eval_count: 10,
        eval_count: 1549,
      };
    };
    show = async (_opts: { model: string }) => ({ capabilities: ["completion", "thinking"] });
    embed = async (_opts: unknown) => ({ embeddings: [[0.1]] });
  },
}));

const { LocalProviderLive } = await import("../src/providers/local.js");
import { LLMService } from "../src/llm-service.js";
import { LLMConfig } from "../src/llm-config.js";
import type { StreamEvent } from "../src/types.js";
import { StructuredUsageRef } from "../src/structured-parse-retry.js";
import { ollamaStructuredAttempt } from "../src/providers/ollama-structured-attempt.js";
import { makeLLMConfig } from "./helpers/llm-config.js";

const configLayer = Layer.succeed(
  LLMConfig,
  makeLLMConfig({ defaultProvider: "ollama", defaultModel: "qwen3:4b", ollamaEndpoint: "http://localhost:11434" }),
);
const provide = <A, E>(eff: Effect.Effect<A, E, LLMService>) =>
  Effect.runPromise(eff.pipe(Effect.provide(LocalProviderLive.pipe(Layer.provide(configLayer)))));

const runComplete = (thinking: boolean | undefined) =>
  provide(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({
        messages: [{ role: "user", content: "hi" }],
        model: "qwen3:4b",
        ...(thinking !== undefined ? { thinking } : {}),
      });
    }),
  );

const runStream = (thinking: boolean | undefined): Promise<StreamEvent[]> =>
  provide(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const s = yield* llm.stream({
        messages: [{ role: "user", content: "hi" }],
        model: "qwen3:4b",
        ...(thinking !== undefined ? { thinking } : {}),
      });
      return Array.from(yield* Stream.runCollect(s));
    }),
  );

/** Chunk a recorded content string the way a stream would deliver it. */
const chunked = (text: string, size: number): MockChunk[] => {
  const out: MockChunk[] = [];
  for (let i = 0; i < text.length; i += size) {
    out.push({ message: { role: "assistant", content: text.slice(i, i + size) } });
  }
  out.push({ done: true, done_reason: "stop", message: { role: "assistant", content: "" }, prompt_eval_count: 10, eval_count: 1549 });
  return out;
};

describe("local complete() — thinking off, model still reasons", () => {
  it("bare </think>: reasoning leaves the answer; thinkingSuppressed false", async () => {
    completeContent = BARE_CLOSE;
    const r = await runComplete(false);
    expect(chatCalls.at(-1)?.think).toBe(false);
    expect(r.content).toBe(ANSWER);
    expect(r.thinking).toStartWith("Okay, let's see.");
    expect(r.resolvedParams?.thinkingSuppressed).toBe(false);
  }, 15000);

  it("<think>...</think>: reasoning leaves the answer", async () => {
    completeContent = OPENED;
    const r = await runComplete(false);
    expect(r.content).toBe("The task was completed: prices.md is written.");
    expect(r.thinking).toBe("Okay, let's see. The user wants prices for BTC.");
    expect(r.resolvedParams?.thinkingSuppressed).toBe(false);
  }, 15000);

  it("a literal </think> mid-sentence stays; thinkingSuppressed true", async () => {
    completeContent = LITERAL_MID_SENTENCE;
    const r = await runComplete(false);
    expect(r.content).toBe(LITERAL_MID_SENTENCE);
    expect(r.thinking).toBeUndefined();
    expect(r.resolvedParams?.thinkingSuppressed).toBe(true);
  }, 15000);

  it("thinking not requested off: content untouched, no thinkingSuppressed", async () => {
    completeContent = BARE_CLOSE;
    const r = await runComplete(undefined);
    expect(r.content).toBe(BARE_CLOSE);
    expect(r.resolvedParams?.thinkingSuppressed).toBeUndefined();
  }, 15000);
});

describe("local stream() — thinking off, model still reasons", () => {
  const textOf = (events: StreamEvent[]) =>
    events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join("");
  const completeOf = (events: StreamEvent[]) => {
    const c = events.find((e) => e.type === "content_complete");
    if (c?.type !== "content_complete") throw new Error("expected content_complete");
    return c;
  };
  const usageOf = (events: StreamEvent[]) => {
    const u = events.find((e) => e.type === "usage");
    if (u?.type !== "usage") throw new Error("expected usage");
    return u;
  };

  for (const size of [1, 5, 64]) {
    it(`bare </think> split across ${size}-char chunks: no reasoning in text deltas or content`, async () => {
      streamChunks = chunked(BARE_CLOSE, size);
      const events = await runStream(false);
      expect(textOf(events)).toBe(ANSWER);
      expect(completeOf(events).content).toBe(ANSWER);
      expect(completeOf(events).thinking).toStartWith("Okay, let's see.");
      expect(events.some((e) => e.type === "thinking_delta")).toBe(true);
      expect(usageOf(events).resolvedParams?.thinkingSuppressed).toBe(false);
    }, 15000);
  }

  it("<think>...</think> streamed: reasoning leaves the answer", async () => {
    streamChunks = chunked(OPENED, 4);
    const events = await runStream(false);
    expect(completeOf(events).content).toBe("The task was completed: prices.md is written.");
    expect(textOf(events)).toBe("The task was completed: prices.md is written.");
    expect(usageOf(events).resolvedParams?.thinkingSuppressed).toBe(false);
  }, 15000);

  it("literal </think> mid-sentence streamed: answer intact; thinkingSuppressed true", async () => {
    streamChunks = chunked(LITERAL_MID_SENTENCE, 6);
    const events = await runStream(false);
    expect(textOf(events)).toBe(LITERAL_MID_SENTENCE);
    expect(completeOf(events).content).toBe(LITERAL_MID_SENTENCE);
    expect(events.some((e) => e.type === "thinking_delta")).toBe(false);
    expect(usageOf(events).resolvedParams?.thinkingSuppressed).toBe(true);
  }, 15000);

  it("reasoning on the thinking channel despite think:false is reported, not dropped", async () => {
    streamChunks = [
      { message: { role: "assistant", content: "", thinking: "still thinking" } },
      ...chunked("4", 1),
    ];
    const events = await runStream(false);
    expect(completeOf(events).thinking).toBe("still thinking");
    expect(completeOf(events).content).toBe("4");
    expect(usageOf(events).resolvedParams?.thinkingSuppressed).toBe(false);
  }, 15000);
});

// completeStructured() defaults thinking off too (H3 2026-11-06), so the same
// leading block would prefix the JSON and fail the parse on every attempt.
describe("local completeStructured() — thinking off, model still reasons", () => {
  const Out = Schema.Struct({ a: Schema.Number });
  const Note = Schema.Struct({ note: Schema.String });
  const runStructured = <A, I>(schema: Schema.Schema<A, I>) =>
    provide(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const value = yield* llm.completeStructured({
          messages: [{ role: "user", content: "hi" }],
          model: "qwen3:4b",
          outputSchema: schema as Schema.Schema<A>,
          maxParseRetries: 0,
        });
        return { value, usage: yield* FiberRef.get(StructuredUsageRef) };
      }),
    );

  it("bare </think> before the JSON: parses; reasoning counted as thinkingChars", async () => {
    completeContent = "Okay, let's see. The user wants a.\n</think>\n\n{\"a\":1}";
    const r = await runStructured(Out);
    expect(chatCalls.at(-1)?.think).toBe(false);
    expect(r.value).toEqual({ a: 1 });
    expect(r.usage?.attempts?.[0]?.thinkingChars).toBe("Okay, let's see. The user wants a.".length);
  }, 15000);

  it("<think>...</think> before the JSON: parses", async () => {
    completeContent = "<think>\nweighing a\n</think>\n{\"a\":2}";
    const r = await runStructured(Out);
    expect(r.value).toEqual({ a: 2 });
  }, 15000);

  it("seam: ollamaStructuredAttempt splits only when think was sent false", () => {
    const response = { done_reason: "stop", message: { content: "weighing\n</think>\n{\"a\":1}" } };
    expect(ollamaStructuredAttempt(response, false)).toMatchObject({ content: "{\"a\":1}", thinkingChars: "weighing".length });
    expect(ollamaStructuredAttempt(response, undefined).content).toBe(response.message.content);
    expect(ollamaStructuredAttempt(response, true).content).toBe(response.message.content);
  });

  it("a </think> inside a JSON string value is left alone", async () => {
    completeContent = "{\n  \"note\": \"</think>\"\n}";
    const r = await runStructured(Note);
    expect(r.value).toEqual({ note: "</think>" });
    expect(r.usage?.attempts?.[0]?.thinkingChars).toBeUndefined();
  }, 15000);
});

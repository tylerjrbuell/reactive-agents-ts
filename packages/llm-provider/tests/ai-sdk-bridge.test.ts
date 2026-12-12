/**
 * Conformance: the Vercel AI SDK bridge (`.withProvider("ai-sdk", { model })`)
 * against fake `LanguageModelV2` and `LanguageModelV3` models. Pins the
 * LLMService contract every provider meets: tools reach BOTH complete() and
 * stream(), native tool calls map both ways, stream event order, usage honesty,
 * error mapping, abort, and V2 backward compatibility.
 */
import { describe, expect, it } from "bun:test";
import { Cause, Chunk, Effect, Exit, Fiber, Stream } from "effect";
import { createLLMProviderLayer } from "../src/runtime.js";
import { LLMService } from "../src/llm-service.js";
import type { CompletionRequest, StreamEvent } from "../src/types.js";
import type { AiSdkLanguageModel, AiSdkStreamPartV2, AiSdkStreamPartV3 } from "../src/providers/ai-sdk-messages.js";
import { makeFakeAiSdkModel, makeFakeAiSdkV3Model } from "./helpers/fake-ai-sdk-model.js";
import { mapProviderError } from "../src/provider-error.js";
import { normalizeAiSdkError } from "../src/providers/ai-sdk-bridge.js";

const layerFor = (model: AiSdkLanguageModel | undefined) =>
  createLLMProviderLayer("ai-sdk", undefined, undefined, { languageModel: model }, false);

const run = <A, E>(model: AiSdkLanguageModel | undefined, f: (llm: typeof LLMService.Service) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* f(llm);
    }).pipe(Effect.provide(layerFor(model))),
  );

const runExit = <A, E>(model: AiSdkLanguageModel | undefined, f: (llm: typeof LLMService.Service) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.exit(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* f(llm);
      }).pipe(Effect.provide(layerFor(model))),
    ),
  );

const collect = (request: CompletionRequest, model: AiSdkLanguageModel): Promise<readonly StreamEvent[]> =>
  run(model, (llm) =>
    Effect.flatMap(llm.stream(request), (s) => Stream.runCollect(s).pipe(Effect.map(Chunk.toReadonlyArray))),
  );

const failureOf = <E>(exit: Exit.Exit<unknown, E>): unknown => {
  if (!Exit.isFailure(exit)) return undefined;
  const failure = Cause.failureOption(exit.cause);
  return failure._tag === "Some" ? failure.value : undefined;
};

const tool = {
  name: "get-weather",
  description: "Weather lookup",
  inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
};

describe("ai-sdk bridge: complete()", () => {
  it("maps text, usage and the model id", async () => {
    const fake = makeFakeAiSdkModel({
      modelId: "m-1",
      generate: { content: [{ type: "text", text: "Hel" }, { type: "text", text: "lo" }], usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "hi" }], systemPrompt: "be brief" }));
    expect(res.content).toBe("Hello");
    expect(res.stopReason).toBe("end_turn");
    expect(res.model).toBe("m-1");
    expect(res.usage.inputTokens).toBe(10);
    expect(res.usage.outputTokens).toBe(4);
    expect(res.usage.totalTokens).toBe(14);
    // The system prompt goes first, then the user turn.
    const prompt = fake.generateCalls[0]!.prompt;
    expect(prompt[0]).toEqual({ role: "system", content: "be brief" });
    expect(prompt[1]).toEqual({ role: "user", content: [{ type: "text", text: "hi" }] });
  });

  it("passes tools to the model and maps native tool calls back", async () => {
    const fake = makeFakeAiSdkModel({
      generate: {
        content: [
          { type: "reasoning", text: "thinking..." },
          { type: "tool-call", toolCallId: "c1", toolName: "get-weather", input: '{"city":"Paris"}' },
          { type: "tool-call", toolCallId: "c2", toolName: "get-weather", input: "not json" },
        ],
        finishReason: "tool-calls",
      },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "weather?" }], tools: [tool] }));
    const sent = fake.generateCalls[0]!;
    expect(sent.tools?.[0]).toMatchObject({ type: "function", name: "get-weather", description: "Weather lookup" });
    expect(res.stopReason).toBe("tool_use");
    expect(res.thinking).toBe("thinking...");
    expect(res.toolCalls?.[0]).toEqual({ id: "c1", name: "get-weather", input: { city: "Paris" } });
    // Unparseable arguments stay visible to RA's healing pipeline as { raw }.
    expect(res.toolCalls?.[1]?.input).toEqual({ raw: "not json" });
  });

  it("skips provider-executed tool calls", async () => {
    const fake = makeFakeAiSdkModel({
      generate: { content: [{ type: "tool-call", toolCallId: "p1", toolName: "web_search", input: "{}", providerExecuted: true }, { type: "text", text: "done" }] },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }], tools: [tool] }));
    expect(res.toolCalls).toBeUndefined();
    expect(res.stopReason).toBe("end_turn");
  });

  it("maps length to max_tokens and forwards sampling params", async () => {
    const fake = makeFakeAiSdkModel({ generate: { content: [{ type: "text", text: "cut" }], finishReason: "length" } });
    const res = await run(fake.model, (llm) =>
      llm.complete({ messages: [{ role: "user", content: "x" }], maxTokens: 77, temperature: 0.3, stopSequences: ["END"] }),
    );
    expect(res.stopReason).toBe("max_tokens");
    expect(fake.generateCalls[0]).toMatchObject({ maxOutputTokens: 77, temperature: 0.3, stopSequences: ["END"] });
  });

  it("forces a tool call when toolChoice is required", async () => {
    const fake = makeFakeAiSdkModel({ generate: { content: [{ type: "text", text: "x" }] } });
    await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }], tools: [tool], toolChoice: "required" }));
    expect(fake.generateCalls[0]!.toolChoice).toEqual({ type: "required" });
  });

  it("round-trips tool calls and results with the tool name from the call", async () => {
    const fake = makeFakeAiSdkModel({ generate: { content: [{ type: "text", text: "ok" }] } });
    await run(fake.model, (llm) =>
      llm.complete({
        messages: [
          { role: "user", content: "weather?" },
          { role: "assistant", content: [{ type: "text", text: "checking" }, { type: "tool_use", id: "c1", name: "get-weather", input: { city: "Paris" } }, { type: "tool_use", id: "c2", name: "get-weather", input: { city: "Rome" } }] },
          { role: "tool", toolCallId: "c1", content: "sunny" },
          { role: "tool", toolCallId: "c2", toolName: "get-weather", content: "rainy" },
        ],
      }),
    );
    const prompt = fake.generateCalls[0]!.prompt;
    expect(prompt[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "checking" },
        { type: "tool-call", toolCallId: "c1", toolName: "get-weather", input: { city: "Paris" } },
        { type: "tool-call", toolCallId: "c2", toolName: "get-weather", input: { city: "Rome" } },
      ],
    });
    // Consecutive results merge into one tool message; the name comes from the assistant call.
    expect(prompt[2]).toEqual({
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "c1", toolName: "get-weather", output: { type: "text", value: "sunny" } },
        { type: "tool-result", toolCallId: "c2", toolName: "get-weather", output: { type: "text", value: "rainy" } },
      ],
    });
    expect(prompt).toHaveLength(3);
  });
});

describe("ai-sdk bridge: usage", () => {
  it("reports absent counts as absent and an unknown price as unknown (never free)", async () => {
    const fake = makeFakeAiSdkModel({ provider: "amazon-bedrock", modelId: "anthropic.claude-x", generate: { content: [{ type: "text", text: "x" }], usage: { outputTokens: 5 } } });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect(res.usage.inputTokens).toBeUndefined();
    expect(res.usage.outputTokens).toBe(5);
    expect(res.usage.priceSource).toBe("unknown");
    expect(res.usage.estimatedCost).toBeUndefined();
  });

  it("maps cached and reasoning tokens and leaves cached usage unpriced", async () => {
    const fake = makeFakeAiSdkModel({
      provider: "openai.chat",
      modelId: "gpt-4o",
      generate: { content: [{ type: "text", text: "x" }], usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100, cachedInputTokens: 400, reasoningTokens: 30 } },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect(res.usage.cacheReadInputTokens).toBe(400);
    expect(res.usage.reasoningTokens).toBe(30);
    expect(res.usage.priceSource).toBe("unknown");
  });

  it("prices from the PriceBook when the model id is known and nothing was cached", async () => {
    const fake = makeFakeAiSdkModel({
      provider: "openai.chat",
      modelId: "gpt-4o",
      generate: { content: [{ type: "text", text: "x" }], usage: { inputTokens: 1000, outputTokens: 100 } },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect(res.usage.priceSource).toBe("price-book");
    expect(res.usage.estimatedCost).toBeGreaterThan(0);
  });
});

describe("ai-sdk bridge: stream()", () => {
  it("passes tools to doStream and emits events in order", async () => {
    const fake = makeFakeAiSdkModel({
      stream: [
        { type: "text-delta", id: "t", delta: "Hel" },
        { type: "reasoning-delta", id: "r", delta: "hmm" },
        { type: "text-delta", id: "t", delta: "lo" },
        // Spec parts the bridge deliberately ignores (the final tool-call carries the whole input).
        { type: "tool-input-start", id: "c1", toolName: "get-weather" } as AiSdkStreamPartV2,
        { type: "tool-input-delta", id: "c1", delta: '{"city"' } as AiSdkStreamPartV2,
        { type: "tool-call", toolCallId: "c1", toolName: "get-weather", input: '{"city":"Paris"}' },
        { type: "tool-call", toolCallId: "c2", toolName: "get-weather", input: '{"city":"Rome"}' },
        { type: "finish", finishReason: "tool-calls", usage: { inputTokens: 8, outputTokens: 3 } },
      ],
    });
    const events = await collect({ messages: [{ role: "user", content: "weather?" }], tools: [tool] }, fake.model);
    expect(fake.streamCalls[0]!.tools?.[0]?.name).toBe("get-weather");
    expect(events.map((e) => e.type)).toEqual([
      "text_delta",
      "thinking_delta",
      "text_delta",
      "tool_use_start",
      "tool_use_delta",
      "tool_use_start",
      "tool_use_delta",
      "content_complete",
      "usage",
    ]);
    // Each call's arguments travel whole, paired with its own start event.
    expect(events[3]).toEqual({ type: "tool_use_start", id: "c1", name: "get-weather" });
    expect(events[4]).toEqual({ type: "tool_use_delta", input: '{"city":"Paris"}' });
    expect(events[6]).toEqual({ type: "tool_use_delta", input: '{"city":"Rome"}' });
    expect(events[7]).toMatchObject({ type: "content_complete", content: "Hello", thinking: "hmm", stopReason: "tool_use" });
    expect(events[8]).toMatchObject({ type: "usage", usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 } });
  });

  it("emits no usage event when the model reported no counts", async () => {
    const fake = makeFakeAiSdkModel({
      stream: [{ type: "text-delta", id: "t", delta: "hi" }, { type: "finish", finishReason: "stop", usage: {} }],
    });
    const events = await collect({ messages: [{ role: "user", content: "x" }] }, fake.model);
    expect(events.map((e) => e.type)).toEqual(["text_delta", "content_complete"]);
  });

  it("maps a length finish to max_tokens on content_complete", async () => {
    const fake = makeFakeAiSdkModel({
      stream: [{ type: "text-delta", id: "t", delta: "cut" }, { type: "finish", finishReason: "length", usage: { inputTokens: 1, outputTokens: 1 } }],
    });
    const events = await collect({ messages: [{ role: "user", content: "x" }] }, fake.model);
    expect(events.find((e) => e.type === "content_complete")).toMatchObject({ stopReason: "max_tokens" });
  });

  it("fails the stream with a mapped error on an error part", async () => {
    const fake = makeFakeAiSdkModel({
      stream: [{ type: "text-delta", id: "t", delta: "x" }, { type: "error", error: Object.assign(new Error("Unauthorized: invalid api key"), { statusCode: 401 }) }],
    });
    const exit = await runExit(fake.model, (llm) =>
      Effect.flatMap(llm.stream({ messages: [{ role: "user", content: "x" }] }), (s) => Stream.runCollect(s)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect((failureOf(exit) as { _tag: string })._tag).toBe("LLMError");
  });
});

describe("ai-sdk bridge: errors", () => {
  // Mapper-level (a rate limit is retried with backoff, which would make an end-to-end case slow).
  it("maps a 429 with response headers to LLMRateLimitError honoring retry-after", () => {
    const raw = Object.assign(new Error("Rate limit exceeded"), { statusCode: 429, responseHeaders: { "retry-after": "7" } });
    const err = mapProviderError(normalizeAiSdkError(raw), "ai-sdk", "m") as { _tag: string; retryAfterMs: number };
    expect(err._tag).toBe("LLMRateLimitError");
    expect(err.retryAfterMs).toBe(7000);
  });

  it("maps other provider failures to a typed LLM error without leaking the raw object", async () => {
    const fake = makeFakeAiSdkModel({
      generate: () => Promise.reject(Object.assign(new Error("Bad request: nope"), { statusCode: 400 })),
    });
    const exit = await runExit(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    const err = failureOf(exit) as { _tag: string; message: string; status?: number };
    expect(err._tag).toBe("LLMError");
    expect(err.status).toBe(400);
    expect(err.message).toContain("nope");
  });

  it("fails every model call, with the fix named, when no model was given", async () => {
    const exit = await runExit(undefined, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect((failureOf(exit) as { message: string }).message).toContain('.withProvider("ai-sdk", { model');
  });

  it("rejects a model of an unsupported spec version, naming the fix", async () => {
    const fake = makeFakeAiSdkModel({});
    // A model of an unsupported spec, as a JS caller could pass one.
    const v4: AiSdkLanguageModel = { ...fake.model, specificationVersion: "v4" as never };
    const exit = await runExit(v4, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    const msg = (failureOf(exit) as { message: string }).message;
    expect(msg).toContain('implements "v4"');
    expect(msg).toContain('"v2"');
    expect(msg).toContain('"v3"');

    const v1: AiSdkLanguageModel = { ...fake.model, specificationVersion: "v1" as never };
    const exitV1 = await runExit(v1, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect((failureOf(exitV1) as { message: string }).message).toContain('implements "v1"');
  }, 15000);

  it("cannot embed: fails with a typed error", async () => {
    const fake = makeFakeAiSdkModel({});
    const exit = await runExit(fake.model, (llm) => llm.embed(["a"]));
    expect((failureOf(exit) as { message: string }).message).toContain("cannot embed");
  });
});

describe("ai-sdk bridge: cancellation and structured output", () => {
  it("hands the model an abort signal that fires when the fiber is interrupted", async () => {
    let seen: AbortSignal | undefined;
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const fake = makeFakeAiSdkModel({
      generate: (options) => {
        seen = options.abortSignal;
        started();
        return new Promise(() => {});
      },
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const fiber = yield* Effect.fork(llm.complete({ messages: [{ role: "user", content: "x" }] }));
        yield* Effect.promise(() => startedP);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(layerFor(fake.model))),
    );
    expect(seen?.aborted).toBe(true);
  });

  it("completes structured output through doGenerate", async () => {
    const { Schema } = await import("effect");
    const fake = makeFakeAiSdkModel({ generate: { content: [{ type: "text", text: '{"n":3}' }], usage: { inputTokens: 5, outputTokens: 2 } } });
    const out = await run(fake.model, (llm) =>
      llm.completeStructured({ messages: [{ role: "user", content: "give n" }], outputSchema: Schema.Struct({ n: Schema.Number }) }),
    );
    expect(out).toEqual({ n: 3 });
  });
});

describe("ai-sdk bridge (LanguageModelV3): complete()", () => {
  it("maps text, nested V3 usage, response modelId, and unified stop reason", async () => {
    const fake = makeFakeAiSdkV3Model({
      modelId: "m-v3-1",
      generate: {
        content: [{ type: "text", text: "Hel" }, { type: "text", text: "lo V3" }],
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: {
          inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
        response: { modelId: "m-v3-resolved" },
      },
    });
    const res = await run(fake.model, (llm) =>
      llm.complete({ messages: [{ role: "user", content: "hi" }], systemPrompt: "be brief" }),
    );
    expect(res.content).toBe("Hello V3");
    expect(res.stopReason).toBe("end_turn");
    expect(res.model).toBe("m-v3-resolved");
    expect(res.usage.inputTokens).toBe(12);
    expect(res.usage.outputTokens).toBe(5);
    expect(res.usage.totalTokens).toBe(17);
    const prompt = fake.generateCalls[0]!.prompt;
    expect(prompt[0]).toEqual({ role: "system", content: "be brief" });
    expect(prompt[1]).toEqual({ role: "user", content: [{ type: "text", text: "hi" }] });
  }, 15000);

  it("passes tools to V3 model and maps native tool calls, reasoning, and malformed inputs", async () => {
    const fake = makeFakeAiSdkV3Model({
      generate: {
        content: [
          { type: "reasoning", text: "v3 reasoning..." },
          { type: "tool-call", toolCallId: "c1", toolName: "get-weather", input: '{"city":"Tokyo"}' },
          { type: "tool-call", toolCallId: "c2", toolName: "get-weather", input: "{bad json" },
          { type: "tool-call", toolCallId: "p1", toolName: "web_search", input: "{}", providerExecuted: true },
          { type: "tool-approval-request", approvalId: "a1", toolCallId: "p1" },
        ],
        finishReason: { unified: "tool-calls", raw: "tool_use" },
      },
    });
    const res = await run(fake.model, (llm) =>
      llm.complete({ messages: [{ role: "user", content: "weather?" }], tools: [tool] }),
    );
    expect(fake.generateCalls[0]!.tools?.[0]).toMatchObject({
      type: "function",
      name: "get-weather",
      description: "Weather lookup",
    });
    expect(res.stopReason).toBe("tool_use");
    expect(res.thinking).toBe("v3 reasoning...");
    expect(res.toolCalls).toHaveLength(2);
    expect(res.toolCalls?.[0]).toEqual({ id: "c1", name: "get-weather", input: { city: "Tokyo" } });
    expect(res.toolCalls?.[1]?.input).toEqual({ raw: "{bad json" });
  }, 15000);

  it("maps V3 unified length finishReason to max_tokens and forwards sampling params and toolChoice", async () => {
    const fake = makeFakeAiSdkV3Model({
      generate: {
        content: [{ type: "text", text: "truncated" }],
        finishReason: { unified: "length", raw: "max_tokens" },
      },
    });
    const res = await run(fake.model, (llm) =>
      llm.complete({
        messages: [{ role: "user", content: "x" }],
        maxTokens: 64,
        temperature: 0.2,
        stopSequences: ["STOP"],
        seed: 42,
        tools: [tool],
        toolChoice: "required",
      }),
    );
    expect(res.stopReason).toBe("max_tokens");
    expect(fake.generateCalls[0]).toMatchObject({
      maxOutputTokens: 64,
      temperature: 0.2,
      stopSequences: ["STOP"],
      seed: 42,
      toolChoice: { type: "required" },
    });
  }, 15000);

  it("round-trips V3 multi-turn tool calls and merged tool results", async () => {
    const fake = makeFakeAiSdkV3Model({
      generate: { content: [{ type: "text", text: "done" }], finishReason: { unified: "stop", raw: "stop" } },
    });
    await run(fake.model, (llm) =>
      llm.complete({
        messages: [
          { role: "user", content: "weather?" },
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "v3-1", name: "get-weather", input: { city: "Berlin" } },
            ],
          },
          { role: "tool", toolCallId: "v3-1", content: "cloudy" },
        ],
      }),
    );
    const prompt = fake.generateCalls[0]!.prompt;
    expect(prompt[1]).toEqual({
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "v3-1", toolName: "get-weather", input: { city: "Berlin" } }],
    });
    expect(prompt[2]).toEqual({
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "v3-1", toolName: "get-weather", output: { type: "text", value: "cloudy" } }],
    });
  }, 15000);
});

describe("ai-sdk bridge (LanguageModelV3): usage", () => {
  it("keeps absent V3 counts absent and reports unknown price (never free)", async () => {
    const fake = makeFakeAiSdkV3Model({
      provider: "amazon-bedrock",
      modelId: "anthropic.claude-x",
      generate: {
        content: [{ type: "text", text: "x" }],
        usage: {
          inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 7, text: 7, reasoning: undefined },
        },
      },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect(res.usage.inputTokens).toBeUndefined();
    expect(res.usage.outputTokens).toBe(7);
    expect(res.usage.totalTokens).toBe(7);
    expect(res.usage.priceSource).toBe("unknown");
    expect(res.usage.estimatedCost).toBeUndefined();
  }, 15000);

  it("derives inputTokens/outputTokens from V3 component pools when total is absent", async () => {
    const fake = makeFakeAiSdkV3Model({
      provider: "openai.chat",
      modelId: "gpt-4o",
      generate: {
        content: [{ type: "text", text: "x" }],
        usage: {
          inputTokens: { total: undefined, noCache: 600, cacheRead: 400, cacheWrite: 0 },
          outputTokens: { total: undefined, text: 70, reasoning: 30 },
        },
      },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect(res.usage.inputTokens).toBe(1000);
    expect(res.usage.outputTokens).toBe(100);
    expect(res.usage.totalTokens).toBe(1100);
    expect(res.usage.cacheReadInputTokens).toBe(400);
    expect(res.usage.reasoningTokens).toBe(30);
    expect(res.usage.priceSource).toBe("price-book");
    expect(res.usage.estimatedCost).toBeGreaterThan(0);
  }, 15000);

  it("maps V3 cacheRead, cacheWrite, and reasoning tokens and prices accurately when noCache is reported", async () => {
    const uncached = makeFakeAiSdkV3Model({
      provider: "openai.chat",
      modelId: "gpt-4o",
      generate: {
        content: [{ type: "text", text: "x" }],
        usage: {
          inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 100, text: 100, reasoning: 0 },
        },
      },
    });
    const cached = makeFakeAiSdkV3Model({
      provider: "openai.chat",
      modelId: "gpt-4o",
      generate: {
        content: [{ type: "text", text: "x" }],
        usage: {
          inputTokens: { total: 1000, noCache: 200, cacheRead: 800, cacheWrite: 0 },
          outputTokens: { total: 100, text: 70, reasoning: 30 },
        },
      },
    });
    const uncachedRes = await run(uncached.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    const cachedRes = await run(cached.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect(cachedRes.usage.cacheReadInputTokens).toBe(800);
    expect(cachedRes.usage.reasoningTokens).toBe(30);
    expect(cachedRes.usage.priceSource).toBe("price-book");
    expect(cachedRes.usage.estimatedCost).toBeGreaterThan(0);
    expect(cachedRes.usage.estimatedCost!).toBeLessThan(uncachedRes.usage.estimatedCost!);

    const withWrite = makeFakeAiSdkV3Model({
      provider: "anthropic.messages",
      modelId: "claude-sonnet-4-6",
      generate: {
        content: [{ type: "text", text: "x" }],
        usage: {
          inputTokens: { total: 1000, noCache: 200, cacheRead: 300, cacheWrite: 500 },
          outputTokens: { total: 100, text: 100, reasoning: undefined },
        },
      },
    });
    const writeRes = await run(withWrite.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect(writeRes.usage.cacheReadInputTokens).toBe(300);
    expect(writeRes.usage.cacheCreationInputTokens).toBe(500);
    expect(writeRes.usage.reasoningTokens).toBeUndefined();
    expect(writeRes.usage.priceSource).toBe("price-book");
    expect(writeRes.usage.estimatedCost).toBeGreaterThan(0);
  }, 15000);

  it("leaves V3 cached usage unpriced when noCache is absent (no guessing)", async () => {
    const fake = makeFakeAiSdkV3Model({
      provider: "openai.chat",
      modelId: "gpt-4o",
      generate: {
        content: [{ type: "text", text: "x" }],
        usage: {
          inputTokens: { total: 1000, noCache: undefined, cacheRead: 400, cacheWrite: undefined },
          outputTokens: { total: 100, text: 100, reasoning: undefined },
        },
      },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect(res.usage.cacheReadInputTokens).toBe(400);
    expect(res.usage.priceSource).toBe("unknown");
    expect(res.usage.estimatedCost).toBeUndefined();
  }, 15000);
});

describe("ai-sdk bridge (LanguageModelV3): stream()", () => {
  it("passes tools to V3 doStream and emits events in order with V3 usage and finishReason", async () => {
    const fake = makeFakeAiSdkV3Model({
      provider: "anthropic.messages",
      modelId: "claude-sonnet-4-6",
      stream: [
        { type: "stream-start", warnings: [] } as AiSdkStreamPartV3,
        { type: "text-delta", id: "t", delta: "Hel" },
        { type: "reasoning-delta", id: "r", delta: "hmm" },
        { type: "text-delta", id: "t", delta: "lo" },
        { type: "tool-input-start", id: "c1", toolName: "get-weather" } as AiSdkStreamPartV3,
        { type: "tool-input-delta", id: "c1", delta: '{"city"' } as AiSdkStreamPartV3,
        { type: "tool-approval-request", approvalId: "a1", toolCallId: "p1" } as AiSdkStreamPartV3,
        { type: "tool-call", toolCallId: "p1", toolName: "web_search", input: "{}", providerExecuted: true },
        { type: "tool-call", toolCallId: "c1", toolName: "get-weather", input: '{"city":"Paris"}' },
        {
          type: "finish",
          finishReason: { unified: "tool-calls", raw: "tool_use" },
          usage: {
            inputTokens: { total: 20, noCache: 10, cacheRead: 6, cacheWrite: 4 },
            outputTokens: { total: 8, text: 5, reasoning: 3 },
          },
        },
      ],
    });
    const events = await collect({ messages: [{ role: "user", content: "weather?" }], tools: [tool] }, fake.model);
    expect(fake.streamCalls[0]!.tools?.[0]?.name).toBe("get-weather");
    expect(events.map((e) => e.type)).toEqual([
      "text_delta",
      "thinking_delta",
      "text_delta",
      "tool_use_start",
      "tool_use_delta",
      "content_complete",
      "usage",
    ]);
    expect(events[3]).toEqual({ type: "tool_use_start", id: "c1", name: "get-weather" });
    expect(events[4]).toEqual({ type: "tool_use_delta", input: '{"city":"Paris"}' });
    expect(events[5]).toMatchObject({ type: "content_complete", content: "Hello", thinking: "hmm", stopReason: "tool_use" });
    expect(events[6]).toMatchObject({
      type: "usage",
      usage: {
        inputTokens: 20,
        outputTokens: 8,
        totalTokens: 28,
        cacheReadInputTokens: 6,
        cacheCreationInputTokens: 4,
        reasoningTokens: 3,
      },
    });
  }, 15000);

  it("maps V3 unified length finishReason in stream to max_tokens", async () => {
    const fake = makeFakeAiSdkV3Model({
      stream: [
        { type: "text-delta", id: "t", delta: "cut" },
        {
          type: "finish",
          finishReason: { unified: "length", raw: "max_tokens" },
          usage: {
            inputTokens: { total: 2, noCache: 2, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 1, text: 1, reasoning: undefined },
          },
        },
      ],
    });
    const events = await collect({ messages: [{ role: "user", content: "x" }] }, fake.model);
    expect(events.find((e) => e.type === "content_complete")).toMatchObject({ stopReason: "max_tokens" });
  }, 15000);

  it("emits no usage event when V3 finish reports all undefined counts", async () => {
    const fake = makeFakeAiSdkV3Model({
      stream: [
        { type: "text-delta", id: "t", delta: "hi" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: undefined },
          usage: {
            inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: undefined, text: undefined, reasoning: undefined },
          },
        },
      ],
    });
    const events = await collect({ messages: [{ role: "user", content: "x" }] }, fake.model);
    expect(events.map((e) => e.type)).toEqual(["text_delta", "content_complete"]);
  }, 15000);

  it("fails the V3 stream with a mapped LLMError on an error part", async () => {
    const fake = makeFakeAiSdkV3Model({
      stream: [
        { type: "text-delta", id: "t", delta: "x" },
        { type: "error", error: Object.assign(new Error("Unauthorized: bad key"), { statusCode: 401 }) },
      ],
    });
    const err = await Effect.gen(function* () {
      const llm = yield* LLMService;
      const s = yield* llm.stream({ messages: [{ role: "user", content: "x" }] });
      return yield* Stream.runCollect(s);
    }).pipe(Effect.provide(layerFor(fake.model)), Effect.flip, Effect.runPromise);
    expect(err._tag).toBe("LLMError");
  }, 15000);
});

describe("ai-sdk bridge (LanguageModelV3): errors, cancellation, and structured output", () => {
  it("maps V3 doGenerate provider errors to typed LLMError", async () => {
    const fake = makeFakeAiSdkV3Model({
      generate: () => Promise.reject(Object.assign(new Error("Bad request: invalid param"), { statusCode: 400 })),
    });
    const err = await Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({ messages: [{ role: "user", content: "x" }] });
    }).pipe(Effect.provide(layerFor(fake.model)), Effect.flip, Effect.runPromise);
    expect(err._tag).toBe("LLMError");
    expect((err as { status?: number }).status).toBe(400);
    expect(err.message).toContain("invalid param");
  }, 15000);

  it("aborts V3 doGenerate when the fiber is interrupted", async () => {
    let seen: AbortSignal | undefined;
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const fake = makeFakeAiSdkV3Model({
      generate: (options) => {
        seen = options.abortSignal;
        started();
        return new Promise(() => {});
      },
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const fiber = yield* Effect.fork(llm.complete({ messages: [{ role: "user", content: "x" }] }));
        yield* Effect.promise(() => startedP);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(layerFor(fake.model))),
    );
    expect(seen?.aborted).toBe(true);
  }, 15000);

  it("aborts V3 doStream when the stream fiber is interrupted", async () => {
    let seen: AbortSignal | undefined;
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const fake = makeFakeAiSdkV3Model({
      stream: (options) => {
        seen = options.abortSignal;
        started();
        return new Promise(() => {});
      },
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({ messages: [{ role: "user", content: "x" }] });
        const fiber = yield* Effect.fork(Stream.runCollect(stream));
        yield* Effect.promise(() => startedP);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(layerFor(fake.model))),
    );
    expect(seen?.aborted).toBe(true);
  }, 15000);

  it("completes structured output through V3 doGenerate and handles V3 length truncation", async () => {
    const { Schema } = await import("effect");
    let attempt = 0;
    const fake = makeFakeAiSdkV3Model({
      generate: async () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            content: [{ type: "text", text: '{"n":' }],
            finishReason: { unified: "length", raw: "max_tokens" },
            usage: {
              inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 2, text: 2, reasoning: 0 },
            },
          };
        }
        return {
          content: [{ type: "text", text: '{"n":7}' }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 8, noCache: 8, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 3, text: 3, reasoning: 0 },
          },
        };
      },
    });
    const out = await run(fake.model, (llm) =>
      llm.completeStructured({
        messages: [{ role: "user", content: "give n" }],
        outputSchema: Schema.Struct({ n: Schema.Number }),
      }),
    );
    expect(out).toEqual({ n: 7 });
    expect(attempt).toBe(2);
  }, 15000);
});

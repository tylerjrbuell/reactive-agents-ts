import { describe, it, expect, mock, beforeAll, afterAll } from "bun:test";
import { Effect, Layer, Schema, Stream } from "effect";

// Bun module mocks are process-global and leak across test FILES. Capture the
// real module and re-install it in afterAll so later files (e.g. runtime
// live-Anthropic tests) hit the real SDK again.
const realAnthropicSdk = { ...(await import("@anthropic-ai/sdk")) };
afterAll(() => {
  mock.module("@anthropic-ai/sdk", () => realAnthropicSdk);
});

// ─── Mock @anthropic-ai/sdk BEFORE the provider module is imported ───
// Pattern mirrors gemini-provider.test.ts. Validates automatic prompt
// caching: a single top-level `cache_control: { type: "ephemeral" }` field
// on the request, replacing the old three hand-placed breakpoints (last
// tool, system text block, last tool_result).

let capturedCreateOpts: Record<string, unknown> | null = null;
let capturedStreamOpts: Record<string, unknown> | null = null;

const mockResponse = {
  id: "msg_test",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "ok" }],
  model: "claude-sonnet-4-6",
  stop_reason: "end_turn",
  usage: {
    input_tokens: 10,
    output_tokens: 5,
    cache_creation_input_tokens: 100,
    cache_read_input_tokens: 500,
  },
};

const mockCreate = mock(async (opts: unknown) => {
  capturedCreateOpts = opts as Record<string, unknown>;
  // completeStructured forces the structured_output tool when thinking is off.
  if ((opts as { tool_choice?: { type?: string } }).tool_choice?.type === "tool") {
    return {
      ...mockResponse,
      content: [{ type: "tool_use", id: "toolu_1", name: "structured_output", input: { a: 1 } }],
      stop_reason: "tool_use",
    };
  }
  return mockResponse;
});

const mockStream = mock((opts: unknown) => {
  capturedStreamOpts = opts as Record<string, unknown>;
  const obj: { on: (event: string, cb: (m: unknown) => void) => unknown } = {
    on(event, cb) {
      if (event === "finalMessage") setTimeout(() => cb(mockResponse), 0);
      return obj;
    },
  };
  return obj;
});

mock.module("@anthropic-ai/sdk", () => ({
  default: class MockAnthropic {
    messages = {
      create: mockCreate,
      stream: mockStream,
    };
  },
}));

import type { LLMService as LLMServiceType } from "../src/index.js";
import type { Layer as EffectLayer } from "effect";

let AnthropicProviderLive: EffectLayer.Layer<LLMServiceType>;
let LLMService: typeof import("../src/index.js")["LLMService"];
let LLMConfig: typeof import("../src/index.js")["LLMConfig"];

beforeAll(async () => {
  const mod = await import("../src/index.js");
  AnthropicProviderLive = mod.AnthropicProviderLive;
  LLMService = mod.LLMService;
  LLMConfig = mod.LLMConfig;
});

function makeLayer() {
  const configLayer = Layer.succeed(LLMConfig, {
    provider: "anthropic" as const,
    apiKey: "test-key",
    defaultModel: "claude-sonnet-4-6",
    defaultMaxTokens: 1024,
    defaultTemperature: 0.5,
    pricingRegistry: undefined,
  });
  return Layer.provide(AnthropicProviderLive, configLayer);
}

describe("Anthropic prompt caching (automatic)", () => {
  it("carries a top-level cache_control: { type: 'ephemeral' } field on complete()", async () => {
    capturedCreateOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({
          messages: [{ role: "user", content: "hi" }],
          systemPrompt: "You are an agent.",
        });
      }).pipe(Effect.provide(makeLayer())),
    );

    expect(capturedCreateOpts).not.toBeNull();
    expect(capturedCreateOpts!.cache_control).toEqual({ type: "ephemeral" });
    // system goes back to a plain string — the array-of-blocks shape was
    // only needed to carry the old per-block cache_control marker.
    expect(capturedCreateOpts!.system).toBe("You are an agent.");
  });

  it("carries a top-level cache_control: { type: 'ephemeral' } field on stream()", async () => {
    capturedStreamOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({
          messages: [{ role: "user", content: "hi" }],
          systemPrompt: "You are an agent.",
        });
        return yield* Stream.runDrain(stream);
      }).pipe(Effect.provide(makeLayer())),
    );

    expect(capturedStreamOpts).not.toBeNull();
    expect(capturedStreamOpts!.cache_control).toEqual({ type: "ephemeral" });
    expect(capturedStreamOpts!.system).toBe("You are an agent.");
  });

  it("no longer marks individual tools with cache_control (automatic caching supersedes it)", async () => {
    capturedCreateOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({
          messages: [{ role: "user", content: "use a tool" }],
          systemPrompt: "agent",
          tools: [
            { name: "first", description: "first tool", inputSchema: {} },
            { name: "second", description: "second tool", inputSchema: {} },
            { name: "third", description: "third tool", inputSchema: {} },
          ],
        });
      }).pipe(Effect.provide(makeLayer())),
    );

    const tools = capturedCreateOpts!.tools as Array<{ name: string; cache_control?: unknown }>;
    expect(tools).toHaveLength(3);
    for (const t of tools) {
      expect(t.cache_control).toBeUndefined();
    }
  });

  it("no longer marks tool_result blocks with cache_control (automatic caching supersedes it)", async () => {
    capturedCreateOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({
          messages: [
            { role: "user", content: "what is X?" },
            { role: "assistant", content: "let me check" },
            { role: "tool", toolCallId: "call_1", content: "X = 42" },
            { role: "assistant", content: "answer is" },
            { role: "tool", toolCallId: "call_2", content: "and here is more" },
            { role: "user", content: "continue" },
          ],
        });
      }).pipe(Effect.provide(makeLayer())),
    );

    const messages = capturedCreateOpts!.messages as Array<{
      role: string;
      content: string | Array<{ type: string; cache_control?: unknown }>;
    }>;

    const toolResultMessages = messages.filter(
      (m) =>
        Array.isArray(m.content) &&
        m.content.some((b) => b.type === "tool_result"),
    );
    expect(toolResultMessages).toHaveLength(2);

    for (const m of toolResultMessages) {
      for (const b of m.content as Array<{ type: string; cache_control?: unknown }>) {
        expect(b.cache_control).toBeUndefined();
      }
    }
  });

  it("surfaces cacheCreationInputTokens + cacheReadInputTokens in usage", async () => {
    capturedCreateOpts = null;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "hi" }],
          systemPrompt: "agent",
        });
      }).pipe(Effect.provide(makeLayer())),
    );

    expect(result.usage.cacheCreationInputTokens).toBe(100);
    expect(result.usage.cacheReadInputTokens).toBe(500);
  });

  it("carries cache_control even when there is no system prompt or tools", async () => {
    capturedCreateOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({
          messages: [
            { role: "user", content: "no tools called" },
            { role: "assistant", content: "ok done" },
            { role: "user", content: "continue" },
          ],
        });
      }).pipe(Effect.provide(makeLayer())),
    );

    expect(capturedCreateOpts!.cache_control).toEqual({ type: "ephemeral" });
    const messages = capturedCreateOpts!.messages as Array<{
      role: string;
      content: string | Array<{ type: string; cache_control?: unknown }>;
    }>;
    for (const m of messages) {
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          expect(b.cache_control).toBeUndefined();
        }
      }
    }
  });
});

describe("Anthropic cache TTL (anthropicCacheTtl, opt-in)", () => {
  const layerWith = (anthropicCacheTtl?: "5m" | "1h") =>
    Layer.provide(
      AnthropicProviderLive,
      Layer.succeed(LLMConfig, {
        provider: "anthropic" as const,
        apiKey: "test-key",
        defaultModel: "claude-sonnet-4-6",
        defaultMaxTokens: 1024,
        defaultTemperature: 0.5,
        pricingRegistry: undefined,
        ...(anthropicCacheTtl !== undefined ? { anthropicCacheTtl } : {}),
      }),
    );

  const callBoth = async (ttl?: "5m" | "1h") => {
    capturedCreateOpts = null;
    capturedStreamOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({ messages: [{ role: "user", content: "hi" }] });
        const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }] });
        yield* Stream.runDrain(s);
      }).pipe(Effect.provide(layerWith(ttl))),
    );
  };

  it("1h sends ttl on complete() and stream()", async () => {
    await callBoth("1h");
    expect(capturedCreateOpts!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(capturedStreamOpts!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("unset and '5m' keep the default body byte-identical (no ttl key)", async () => {
    for (const ttl of [undefined, "5m"] as const) {
      await callBoth(ttl);
      expect(JSON.stringify(capturedCreateOpts!.cache_control)).toBe('{"type":"ephemeral"}');
      expect(JSON.stringify(capturedStreamOpts!.cache_control)).toBe('{"type":"ephemeral"}');
    }
  });

  it("attributes cacheCreation1hInputTokens and prices 1h writes at cacheWrite1h on complete() and stream()", async () => {
    const runComplete = async (ttl?: "5m" | "1h") =>
      Effect.runPromise(
        Effect.gen(function* () {
          const llm = yield* LLMService;
          return yield* llm.complete({ messages: [{ role: "user", content: "hi" }] });
        }).pipe(Effect.provide(layerWith(ttl))),
      );

    const res5m = await runComplete("5m");
    expect(res5m.usage.cacheCreationInputTokens).toBe(100);
    expect(res5m.usage.cacheCreation5mInputTokens).toBe(100);
    expect(res5m.usage.cacheCreation1hInputTokens).toBe(0);
    // claude-sonnet-4-6: input 10*$3 + output 5*$15 + read 500*$0.3 + write5m 100*$3.75 (per 1M)
    expect(res5m.usage.estimatedCost).toBeCloseTo((10 * 3 + 5 * 15 + 500 * 0.3 + 100 * 3.75) / 1e6, 9);

    const res1h = await runComplete("1h");
    expect(res1h.usage.cacheCreationInputTokens).toBe(100);
    expect(res1h.usage.cacheCreation5mInputTokens).toBe(0);
    expect(res1h.usage.cacheCreation1hInputTokens).toBe(100);
    // claude-sonnet-4-6: write1h 100*$6 (per 1M)
    expect(res1h.usage.estimatedCost).toBeCloseTo((10 * 3 + 5 * 15 + 500 * 0.3 + 100 * 6) / 1e6, 9);

    const streamEvents = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }] });
        return yield* Stream.runCollect(s);
      }).pipe(Effect.provide(layerWith("1h"))),
    );
    const usageEvent = Array.from(streamEvents).find((e) => e.type === "usage");
    expect(usageEvent?.type).toBe("usage");
    if (usageEvent?.type === "usage") {
      expect(usageEvent.usage.cacheCreation1hInputTokens).toBe(100);
      expect(usageEvent.usage.cacheCreation5mInputTokens).toBe(0);
      expect(usageEvent.usage.estimatedCost).toBeCloseTo((10 * 3 + 5 * 15 + 500 * 0.3 + 100 * 6) / 1e6, 9);
    }
  });

  it("honors Anthropic wire cache_creation ephemeral_5m/1h split and per-request model.cacheTtl", async () => {
    const splitResponse = {
      ...mockResponse,
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 500,
        cache_creation: {
          ephemeral_5m_input_tokens: 40,
          ephemeral_1h_input_tokens: 60,
        },
      },
    };
    mockCreate.mockImplementationOnce(async (opts: unknown) => {
      capturedCreateOpts = opts as Record<string, unknown>;
      return splitResponse;
    });

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "hi" }],
          model: { provider: "anthropic", model: "claude-sonnet-4-6", cacheTtl: "1h" },
        });
      }).pipe(Effect.provide(layerWith(undefined))),
    );

    expect(capturedCreateOpts!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(res.usage.cacheCreationInputTokens).toBe(100);
    expect(res.usage.cacheCreation5mInputTokens).toBe(40);
    expect(res.usage.cacheCreation1hInputTokens).toBe(60);
    expect(res.usage.estimatedCost).toBeCloseTo(
      (10 * 3 + 5 * 15 + 500 * 0.3 + 40 * 3.75 + 60 * 6) / 1e6,
      9,
    );
  });
});

describe("Anthropic request.model.cacheTtl wire on complete(), stream(), completeStructured()", () => {
  const runAll = async (model: { provider: "anthropic"; model: string; cacheTtl?: "5m" | "1h" } | undefined) => {
    capturedCreateOpts = null;
    capturedStreamOpts = null;
    const structuredOpts: Array<Record<string, unknown> | null> = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({ messages: [{ role: "user", content: "hi" }], ...(model ? { model } : {}) });
        const completeOpts = capturedCreateOpts;
        const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }], ...(model ? { model } : {}) });
        yield* Stream.runDrain(s);
        capturedCreateOpts = null;
        yield* llm.completeStructured({
          messages: [{ role: "user", content: "give a" }],
          outputSchema: Schema.Struct({ a: Schema.Number }),
          ...(model ? { model } : {}),
        });
        structuredOpts.push(completeOpts, capturedCreateOpts);
      }).pipe(Effect.provide(makeLayer())),
    );
    return { complete: structuredOpts[0], structured: structuredOpts[1], stream: capturedStreamOpts };
  };

  it("'1h' adds ttl on all three paths", async () => {
    const r = await runAll({ provider: "anthropic", model: "claude-sonnet-4-6", cacheTtl: "1h" });
    for (const opts of [r.complete, r.stream, r.structured]) {
      expect(opts).not.toBeNull();
      expect(opts!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    }
  });

  it("'5m' and unset are byte-identical to the pre-TTL wire on all three paths", async () => {
    for (const model of [
      { provider: "anthropic" as const, model: "claude-sonnet-4-6", cacheTtl: "5m" as const },
      { provider: "anthropic" as const, model: "claude-sonnet-4-6" },
      undefined,
    ]) {
      const r = await runAll(model);
      for (const opts of [r.complete, r.stream, r.structured]) {
        expect(opts).not.toBeNull();
        expect(JSON.stringify(opts!.cache_control)).toBe('{"type":"ephemeral"}');
      }
    }
  });
});

describe("cacheTtl precedence: request.model > .withModel > .withProvider", () => {
  const callWith = async (
    params: { cacheTtl?: "5m" | "1h"; anthropicCacheTtl?: "5m" | "1h" },
    requestTtl?: "5m" | "1h",
  ) => {
    capturedCreateOpts = null;
    const { createLLMProviderLayer } = await import("../src/runtime.js");
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({
          messages: [{ role: "user", content: "hi" }],
          ...(requestTtl
            ? { model: { provider: "anthropic" as const, model: "claude-sonnet-4-6", cacheTtl: requestTtl } }
            : {}),
        });
      }).pipe(
        Effect.provide(
          createLLMProviderLayer("anthropic", undefined, "claude-sonnet-4-6", { apiKey: "test-key", ...params }),
        ),
      ),
    );
    return JSON.stringify(capturedCreateOpts!.cache_control);
  };

  const H = '{"type":"ephemeral","ttl":"1h"}';
  const F = '{"type":"ephemeral"}';

  it(".withProvider anthropicCacheTtl alone applies", async () => {
    expect(await callWith({ anthropicCacheTtl: "1h" })).toBe(H);
  });
  it(".withModel cacheTtl beats .withProvider anthropicCacheTtl (both directions)", async () => {
    expect(await callWith({ cacheTtl: "1h", anthropicCacheTtl: "5m" })).toBe(H);
    expect(await callWith({ cacheTtl: "5m", anthropicCacheTtl: "1h" })).toBe(F);
  });
  it("request.model.cacheTtl beats both (both directions)", async () => {
    expect(await callWith({ cacheTtl: "5m", anthropicCacheTtl: "5m" }, "1h")).toBe(H);
    expect(await callWith({ cacheTtl: "1h", anthropicCacheTtl: "1h" }, "5m")).toBe(F);
  });
});

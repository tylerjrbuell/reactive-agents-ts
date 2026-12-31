import { describe, it, expect, mock, beforeAll, afterAll } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import type { StreamEvent } from "../src/types.js";

// ─── Mock the `ollama` package BEFORE provider module is imported ───

// Bun module mocks are process-global and leak across test FILES in a full
// `bun test` run. Capture the real module up-front and re-install it in
// afterAll (Bun has no unmock; re-mocking with the real exports is the
// documented restore) so later files — e.g. runtime live-Ollama tests — hit
// the real SDK again.
const realOllamaModule = { ...(await import("ollama")) };
afterAll(() => {
  mock.module("ollama", () => realOllamaModule);
});

type MockChatResponse = {
  model: string;
  message: {
    role: string;
    content: string;
    tool_calls:
      | Array<{ function: { name: string; arguments: unknown } }>
      | undefined;
  };
  done: boolean;
  done_reason: string;
  prompt_eval_count: number;
  eval_count: number;
};

type MockChatStream = {
  abort: () => void;
  [Symbol.asyncIterator]: () => AsyncGenerator<
    Record<string, unknown>,
    void,
    unknown
  >;
};

const mockChat = mock(
  async (_opts: unknown): Promise<MockChatResponse | MockChatStream> => ({
    model: "cogito:14b",
    message: {
      role: "assistant",
      content: "Hello from Ollama mock",
      tool_calls: undefined,
    },
    done: true,
    done_reason: "stop",
    prompt_eval_count: 10,
    eval_count: 5,
  }),
);

const mockEmbed = mock(async (_opts: unknown) => ({
  embeddings: [
    [0.1, 0.2, 0.3],
    [0.4, 0.5, 0.6],
  ],
}));

const mockShow = mock(async (_opts: { model: string }) => ({
  template: "default template without thinking",
}));

mock.module("ollama", () => ({
  Ollama: class MockOllama {
    constructor(_opts?: { host?: string }) {}
    chat = mockChat;
    embed = mockEmbed;
    show = mockShow;
  },
}));

// ─── Lazily resolved imports ───
import type { LLMService as LLMServiceType } from "../src/index.js";
import type { Layer as EffectLayer } from "effect";

let LocalProviderLive: EffectLayer.Layer<LLMServiceType>;
let LLMConfig: (typeof import("../src/index.js"))["LLMConfig"];
let LLMService: (typeof import("../src/index.js"))["LLMService"];

beforeAll(async () => {
  const mod = await import("../src/index.js");
  LocalProviderLive =
    mod.LocalProviderLive as EffectLayer.Layer<LLMServiceType>;
  LLMConfig = mod.LLMConfig;
  LLMService = mod.LLMService;
});

// ─── Test helper ───

const makeTestLayer = () => {
  const testConfig = LLMConfig.of({
    defaultProvider: "ollama",
    defaultModel: "cogito:14b",
    ollamaEndpoint: "http://localhost:11434",
    embeddingConfig: {
      model: "nomic-embed-text",
      dimensions: 3,
      provider: "ollama",
      batchSize: 100,
    },
    supportsPromptCaching: false,
    maxRetries: 1,
    timeoutMs: 30_000,
    defaultMaxTokens: 1024,
    defaultTemperature: 0.7,
  });

  return LocalProviderLive.pipe(
    Layer.provide(Layer.succeed(LLMConfig, testConfig)),
  );
};

const run = <A>(effect: Effect.Effect<A, unknown, LLMServiceType>) => {
  const layer = makeTestLayer();
  return Effect.runPromise(
    effect.pipe(Effect.provide(layer as Layer.Layer<LLMServiceType, unknown>)),
  );
};

// ─── Tests ───

describe("OllamaProviderLive (ollama SDK)", () => {
  // GH temp-threading (Wave-4 close capture): the temperature DEFECT was
  // rooted upstream (packages/runtime reasoning-think.ts:336 drops the
  // commanded config.temperature; think.ts then always stamps the tier
  // PROFILE temperature onto request.temperature, shadowing every adapter's
  // `request.temperature ?? config.defaultTemperature`). These pins certify
  // the ADAPTER half of the contract is innocent — and guard the ?? (not ||)
  // precedence so `temperature: 0` can never be swallowed into the default
  // again by a future refactor.
  describe("temperature threading — adapter contract pins", () => {
    it("complete(): explicit request temperature 0 reaches SDK options verbatim", async () => {
      mockChat.mockClear();
      await run(
        Effect.gen(function* () {
          const llm = yield* LLMService;
          return yield* llm.complete({
            messages: [{ role: "user", content: "Hello" }],
            temperature: 0,
          });
        }),
      );
      const call = mockChat.mock.calls.at(-1)?.[0] as
        | { options?: Record<string, unknown> }
        | undefined;
      expect(call?.options?.temperature).toBe(0);
    });

    it("complete(): unset request temperature falls back to config defaultTemperature", async () => {
      mockChat.mockClear();
      await run(
        Effect.gen(function* () {
          const llm = yield* LLMService;
          return yield* llm.complete({
            messages: [{ role: "user", content: "Hello" }],
          });
        }),
      );
      const call = mockChat.mock.calls.at(-1)?.[0] as
        | { options?: Record<string, unknown> }
        | undefined;
      expect(call?.options?.temperature).toBe(0.7);
    });
  });

  it("complete() returns mapped CompletionResponse", async () => {
    const result = await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "Hello" }],
        });
      }),
    );

    expect(result.content).toBe("Hello from Ollama mock");
    expect(result.stopReason).toBe("end_turn");
    expect(result.model).toBe("cogito:14b");
    expect(result.usage.inputTokens).toBe(10);
    expect(result.usage.outputTokens).toBe(5);
    expect(result.usage.estimatedCost).toBe(0);
  });

  it("complete() passes tools to SDK when provided", async () => {
    await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "Search for test" }],
          tools: [
            {
              name: "search",
              description: "Search the web",
              inputSchema: {
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
              },
            },
          ],
        });
      }),
    );

    const callArgs = mockChat.mock.calls.at(-1)?.[0] as {
      tools?: unknown[];
    };
    expect(callArgs.tools).toBeDefined();
    expect(callArgs.tools!.length).toBe(1);
    expect((callArgs.tools![0] as any).type).toBe("function");
    expect((callArgs.tools![0] as any).function.name).toBe("search");
  });

  it("complete() parses tool_calls from response", async () => {
    mockChat.mockImplementationOnce(async (_opts: unknown) => ({
      model: "cogito:14b",
      message: {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            function: {
              name: "search",
              arguments: { query: "test" },
            },
          },
        ],
      },
      done: true,
      done_reason: "stop",
      prompt_eval_count: 8,
      eval_count: 3,
    }));

    const result = await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "Search for test" }],
          tools: [
            {
              name: "search",
              description: "Search the web",
              inputSchema: {
                type: "object",
                properties: { query: { type: "string" } },
              },
            },
          ],
        });
      }),
    );

    expect(result.stopReason).toBe("tool_use");
    expect(result.toolCalls).toBeDefined();
    expect(result.toolCalls!.length).toBe(1);
    expect(result.toolCalls![0].name).toBe("search");
    expect((result.toolCalls![0].input as any).query).toBe("test");
  });

  it("complete() maps done_reason correctly", async () => {
    mockChat.mockImplementationOnce(
      async () =>
        ({
          model: "cogito:14b",
          message: {
            role: "assistant",
            content: "truncated",
            tool_calls: undefined,
          },
          done: true,
          done_reason: "length",
          prompt_eval_count: 4,
          eval_count: 2,
        }) as any,
    );

    const result = await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "long prompt" }],
        });
      }),
    );

    expect(result.stopReason).toBe("max_tokens");
  });

  it("embed() returns embeddings via SDK", async () => {
    const result = await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.embed(["text one", "text two"]);
      }),
    );

    expect(result.length).toBe(2);
    expect(result[0]).toEqual([0.1, 0.2, 0.3]);
    expect(result[1]).toEqual([0.4, 0.5, 0.6]);
  });

  it("getModelConfig() returns ollama provider", async () => {
    const result = await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.getModelConfig();
      }),
    );

    expect(result.provider).toBe("ollama");
    expect(result.model).toBe("cogito:14b");
  });

  // Off-switch contract (2026-10-24 introspective-harness probe): Ollama runs
  // thinking SERVER-SIDE when the `think` param is absent (bonsai-2, qwen3
  // family), so the old "false → omit param" behavior silently ignored an
  // explicit thinking:false. resolveThinking now returns FALSE for
  // false + capable models (send think:false) and still omits the param for
  // false + non-capable models (nothing to switch off).
  it("complete() omits think param when config.thinking is false on a non-capable model", async () => {
    const configWithNoThinking = LLMConfig.of({
      defaultProvider: "ollama",
      defaultModel: "cogito:14b",
      ollamaEndpoint: "http://localhost:11434",
      embeddingConfig: {
        model: "nomic-embed-text",
        dimensions: 3,
        provider: "ollama",
        batchSize: 100,
      },
      supportsPromptCaching: false,
      maxRetries: 1,
      timeoutMs: 30_000,
      defaultMaxTokens: 1024,
      defaultTemperature: 0.7,
      thinking: false,
    });

    const layer = LocalProviderLive.pipe(
      Layer.provide(Layer.succeed(LLMConfig, configWithNoThinking)),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "Hello" }],
        });
      }).pipe(Effect.provide(layer as Layer.Layer<LLMServiceType, unknown>)),
    );

    const callArgs = mockChat.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    // Non-capable model (cogito:14b static-table: supportsThinkingMode=false):
    // no off-switch to express — think stays omitted.
    expect(callArgs.think).toBeUndefined();
  });

  it("complete() passes think:false when config.thinking is false on a capable model", async () => {
    // Capability advertised via the mocked /api/show (same seam the think:true
    // test below uses); distinct model name keeps the process-global
    // thinkingCapabilityCache from cross-contaminating arms.
    mockShow.mockImplementationOnce(async () => ({
      template: "qwen3 thinking template",
      capabilities: ["thinking"],
    }));

    const configOff = LLMConfig.of({
      defaultProvider: "ollama",
      defaultModel: "qwen3.5-offswitch-test",
      ollamaEndpoint: "http://localhost:11434",
      embeddingConfig: {
        model: "nomic-embed-text",
        dimensions: 3,
        provider: "ollama",
        batchSize: 100,
      },
      supportsPromptCaching: false,
      maxRetries: 1,
      timeoutMs: 30_000,
      defaultMaxTokens: 1024,
      defaultTemperature: 0.7,
      thinking: false,
    });

    const layer = LocalProviderLive.pipe(
      Layer.provide(Layer.succeed(LLMConfig, configOff)),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "Hello" }],
        });
      }).pipe(Effect.provide(layer as Layer.Layer<LLMServiceType, unknown>)),
    );

    const callArgs = mockChat.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    // Capable model + thinking:false → the off-switch must reach the wire,
    // otherwise Ollama's server-side default thinking runs anyway.
    expect(callArgs.think).toBe(false);
    // Off thinking must not pay the widening allowance.
    const options = callArgs.options as Record<string, unknown>;
    expect(options.num_predict).toBe(1024);
  });

  it("complete() passes think:true when config.thinking is true", async () => {
    // W7 / FIX-3: thinking is opt-in AND capability-gated. The static mock
    // /api/show returns a template without thinking; for THIS test we
    // override show to advertise the capability so resolveThinking()
    // confirms it can pass `think: true` through.
    mockShow.mockImplementationOnce(async () => ({
      template: "qwen3 thinking template",
      capabilities: ["thinking"],
    }));

    const configWithThinking = LLMConfig.of({
      defaultProvider: "ollama",
      defaultModel: "qwen3.5-thinking-test",
      ollamaEndpoint: "http://localhost:11434",
      embeddingConfig: {
        model: "nomic-embed-text",
        dimensions: 3,
        provider: "ollama",
        batchSize: 100,
      },
      supportsPromptCaching: false,
      maxRetries: 1,
      timeoutMs: 30_000,
      defaultMaxTokens: 1024,
      defaultTemperature: 0.7,
      thinking: true,
    });

    const layer = LocalProviderLive.pipe(
      Layer.provide(Layer.succeed(LLMConfig, configWithThinking)),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "Hello" }],
        });
      }).pipe(Effect.provide(layer as Layer.Layer<LLMServiceType, unknown>)),
    );

    const callArgs = mockChat.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(callArgs.think).toBe(true);
  });

  it("complete() auto-detects thinking via /api/show when config.thinking is undefined", async () => {
    // Mock show to return a template with thinking support
    mockShow.mockImplementationOnce(async () => ({
      template: "some template with think tag support",
    }));

    const configAutoDetect = LLMConfig.of({
      defaultProvider: "ollama",
      defaultModel: "qwen3.5",
      ollamaEndpoint: "http://localhost:11434",
      embeddingConfig: {
        model: "nomic-embed-text",
        dimensions: 3,
        provider: "ollama",
        batchSize: 100,
      },
      supportsPromptCaching: false,
      maxRetries: 1,
      timeoutMs: 30_000,
      defaultMaxTokens: 1024,
      defaultTemperature: 0.7,
      // thinking: undefined — auto-detect
    });

    const layer = LocalProviderLive.pipe(
      Layer.provide(Layer.succeed(LLMConfig, configAutoDetect)),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "Hello" }],
        });
      }).pipe(Effect.provide(layer as Layer.Layer<LLMServiceType, unknown>)),
    );

    // Should have called show() to check thinking capability
    expect(mockShow).toHaveBeenCalled();
  });
});

// Plan 9 Phase 4 stage C: image parts reach the wire (were silently dropped).
describe("Ollama image parts — adapter wiring pin", () => {
  const imageTurn = {
    role: "user" as const,
    content: [
      { type: "text" as const, text: "what is this?" },
      { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: "iVBORw0KGgo=" } },
    ],
  };

  it("vision model (probe reports vision): image rides the images array", async () => {
    mockShow.mockImplementationOnce(async () => ({
      template: "default template without thinking",
      capabilities: ["completion", "vision"],
    }) as { template: string });
    mockChat.mockClear();
    await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({ model: "stage-c-vision-probe:7b", messages: [imageTurn] });
      }),
    );
    const call = mockChat.mock.calls.at(-1)?.[0] as { messages: unknown[] };
    expect(call.messages).toEqual([{ role: "user", content: "what is this?", images: ["iVBORw0KGgo="] }]);
  });

  it("non-vision model (static row): image becomes a deterministic stub", async () => {
    mockChat.mockClear();
    await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({ model: "qwen3:4b", messages: [imageTurn] });
      }),
    );
    const call = mockChat.mock.calls.at(-1)?.[0] as { messages: unknown[] };
    expect(call.messages).toEqual([
      { role: "user", content: "what is this?[image omitted: image/png, 1 KB; model has no image input]" },
    ]);
  });
});

describe("lenient tool-call arguments (provider boundary)", () => {
  const tools = [{ name: "search", description: "d", inputSchema: { query: { type: "string" } } }] as never;
  const forced = { toolChoice: "required" as const, tools };

  it("normalizeToolArguments parses stringified (fenced, trailing-comma) objects", async () => {
    const { normalizeToolArguments } = await import("../src/providers/ollama-tools.js");
    expect(normalizeToolArguments('{"q":"x"}')).toEqual({ q: "x" });
    expect(normalizeToolArguments('```json\n{"q":"x",}\n```')).toEqual({ q: "x" });
  });

  it("normalizeToolArguments passes objects through and leaves non-object results unchanged", async () => {
    const { normalizeToolArguments } = await import("../src/providers/ollama-tools.js");
    const obj = { q: "x" };
    expect(normalizeToolArguments(obj)).toBe(obj);
    expect(normalizeToolArguments("[1,2]")).toBe("[1,2]");
    expect(normalizeToolArguments("plain text")).toBe("plain text");
    expect(normalizeToolArguments(undefined)).toBeUndefined();
  });

  it("parseToolCalls normalizes stringified arguments", async () => {
    const { parseToolCalls } = await import("../src/providers/ollama-tools.js");
    const calls = parseToolCalls([{ function: { name: "search", arguments: '{"query":"a",}' } }]);
    expect(calls?.[0]?.input).toEqual({ query: "a" });
  });

  it("parseOllamaForcedToolCall reads fenced, trailing-comma content", async () => {
    const { parseOllamaForcedToolCall } = await import("../src/providers/ollama-tools.js");
    const call = parseOllamaForcedToolCall(forced, '```json\n{"tool":"search","arguments":{"query":"a",},}\n```');
    expect(call?.name).toBe("search");
    expect(call?.input).toEqual({ query: "a" });
  });

  it("parseOllamaForcedToolCall accepts stringified arguments", async () => {
    const { parseOllamaForcedToolCall } = await import("../src/providers/ollama-tools.js");
    const call = parseOllamaForcedToolCall(forced, JSON.stringify({ tool: "search", arguments: '{"query":"a"}' }));
    expect(call?.input).toEqual({ query: "a" });
  });

  it("parseOllamaForcedToolCall still declines non-object arguments", async () => {
    const { parseOllamaForcedToolCall } = await import("../src/providers/ollama-tools.js");
    expect(parseOllamaForcedToolCall(forced, '{"tool":"search","arguments":"nope"}')).toBeUndefined();
  });
});

describe("LocalProviderLive.stream() — native tool_calls audit pins", () => {
  const makeStream = (chunks: ReadonlyArray<Record<string, unknown>>) => ({
    abort() {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield chunk;
      }
    },
  });

  const collectStream = (chunks: ReadonlyArray<Record<string, unknown>>, model = "mimo-v2.6:latest") => {
    mockChat.mockImplementationOnce(async () => makeStream(chunks));
    return run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({
          model,
          messages: [{ role: "user", content: "run a shell command" }],
          tools: [
            {
              name: "shell-execute",
              description: "Execute a shell command",
              inputSchema: {
                type: "object",
                properties: {
                  command: { type: "string" },
                  background: { type: "boolean" },
                  label: { type: "string" },
                  isDaemon: { type: "boolean" },
                },
                required: ["command"],
              },
            },
          ],
        });
        return Array.from(yield* Stream.runCollect(stream)) as StreamEvent[];
      }),
    );
  };

  it("emits object arguments intact when tool_calls arrive on a pre-done chunk and done chunk has no tool_calls", async () => {
    const events = await collectStream([
      {
        model: "mimo-v2.6:latest",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ function: { name: "shell-execute", arguments: { command: "git status" } } }],
        },
        done: false,
      },
      {
        model: "mimo-v2.6:latest",
        message: { role: "assistant", content: "" },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 20,
        eval_count: 8,
      },
    ]);

    const starts = events.filter((e): e is Extract<StreamEvent, { type: "tool_use_start" }> => e.type === "tool_use_start");
    const deltas = events.filter((e): e is Extract<StreamEvent, { type: "tool_use_delta" }> => e.type === "tool_use_delta");
    const complete = events.find((e): e is Extract<StreamEvent, { type: "content_complete" }> => e.type === "content_complete");

    expect(starts).toHaveLength(1);
    expect(starts[0]?.name).toBe("shell-execute");
    expect(deltas).toHaveLength(1);
    expect(JSON.parse(deltas[0]!.input)).toEqual({ command: "git status" });
    expect(complete?.stopReason).toBe("tool_use");
  }, 15000);

  it("does not overwrite or duplicate tool_calls when done chunk carries empty tool_calls: []", async () => {
    const events = await collectStream([
      {
        model: "mimo-v2.6:latest",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ function: { name: "shell-execute", arguments: { command: "ls -la" } } }],
        },
        done: false,
      },
      {
        model: "mimo-v2.6:latest",
        message: { role: "assistant", content: "", tool_calls: [] },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 20,
        eval_count: 8,
      },
    ]);

    const starts = events.filter((e): e is Extract<StreamEvent, { type: "tool_use_start" }> => e.type === "tool_use_start");
    const deltas = events.filter((e): e is Extract<StreamEvent, { type: "tool_use_delta" }> => e.type === "tool_use_delta");
    const complete = events.find((e): e is Extract<StreamEvent, { type: "content_complete" }> => e.type === "content_complete");

    expect(starts).toHaveLength(1);
    expect(deltas).toHaveLength(1);
    expect(JSON.parse(deltas[0]!.input)).toEqual({ command: "ls -la" });
    expect(complete?.stopReason).toBe("tool_use");
  }, 15000);

  it("normalizes stringified JSON arguments (including fenced trailing-comma) in streamed tool_calls", async () => {
    const events = await collectStream([
      {
        model: "mimo-v2.6:latest",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            { function: { name: "shell-execute", arguments: '```json\n{"command":"pwd",}\n```' } },
          ],
        },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 15,
        eval_count: 6,
      },
    ]);

    const deltas = events.filter((e): e is Extract<StreamEvent, { type: "tool_use_delta" }> => e.type === "tool_use_delta");
    expect(deltas).toHaveLength(1);
    expect(JSON.parse(deltas[0]!.input)).toEqual({ command: "pwd" });
  }, 15000);

  it("preserves explicit empty {} arguments faithfully when the model/server emits them", async () => {
    const events = await collectStream([
      {
        model: "mimo-v2.6:latest",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ function: { name: "shell-execute", arguments: {} } }],
        },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 15,
        eval_count: 4,
      },
    ]);

    const starts = events.filter((e): e is Extract<StreamEvent, { type: "tool_use_start" }> => e.type === "tool_use_start");
    const deltas = events.filter((e): e is Extract<StreamEvent, { type: "tool_use_delta" }> => e.type === "tool_use_delta");
    expect(starts).toHaveLength(1);
    expect(starts[0]?.name).toBe("shell-execute");
    expect(deltas).toHaveLength(1);
    expect(JSON.parse(deltas[0]!.input)).toEqual({});
  }, 15000);

  it("preserves multiple tool_calls in one chunk with distinct ids and intact arguments", async () => {
    const events = await collectStream([
      {
        model: "mimo-v2.6:latest",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            { function: { name: "web-search", arguments: { query: "bun test" } } },
            { function: { name: "shell-execute", arguments: { command: "bun --version" } } },
          ],
        },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 25,
        eval_count: 12,
      },
    ]);

    const starts = events.filter((e): e is Extract<StreamEvent, { type: "tool_use_start" }> => e.type === "tool_use_start");
    const deltas = events.filter((e): e is Extract<StreamEvent, { type: "tool_use_delta" }> => e.type === "tool_use_delta");
    expect(starts.map((s) => s.name)).toEqual(["web-search", "shell-execute"]);
    expect(starts[0]?.id).not.toBe(starts[1]?.id);
    expect(deltas.map((d) => JSON.parse(d.input))).toEqual([
      { query: "bun test" },
      { command: "bun --version" },
    ]);
  }, 15000);
});

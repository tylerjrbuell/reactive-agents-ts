// Run: bun test packages/llm-provider/tests/local-structured-thinking.test.ts --timeout 15000
//
// H3 thinking-cap recheck (2026-11-06): Ollama completeStructured sent no
// `think` param and widened num_predict by THINKING_NUM_PREDICT_ALLOWANCE, so
// qwen3:4b planner calls emitted up to 13,855 tokens for a ~200-500 token plan
// JSON. Structured output now defaults thinking OFF (cloud parity: Anthropic /
// OpenAI / LiteLLM / Gemini structured paths only reserve thinking on explicit
// opt-in): unset → `think: false` on capable models, num_predict = maxTokens.
// Explicit opt-in (request or config `thinking: true`) keeps think:true + the
// allowance, exactly like complete(). Activation key: Effect debug log
// `structured-thinking-suppressed`.

import { describe, it, expect, mock, afterAll, beforeEach } from "bun:test";
import { Effect, HashMap, Layer, Logger, LogLevel, Option, Schema, Stream } from "effect";

const realOllamaModule = { ...(await import("ollama")) };
afterAll(() => {
  mock.module("ollama", () => realOllamaModule);
});

const chatCalls: Array<Record<string, unknown>> = [];

mock.module("ollama", () => ({
  Ollama: class MockOllama {
    constructor(_opts?: { host?: string; fetch?: typeof fetch }) {}
    chat = async (opts: Record<string, unknown>) => {
      chatCalls.push(opts);
      if (opts.stream === true) {
        return (async function* () {
          yield {
            done: true,
            done_reason: "stop",
            message: { role: "assistant", content: "ok" },
            prompt_eval_count: 10,
            eval_count: 5,
          };
        })();
      }
      return {
        done: true,
        done_reason: "stop",
        message: { role: "assistant", content: '{"answer":"ok"}' },
        prompt_eval_count: 10,
        eval_count: 5,
      };
    };
    show = async (_opts: { model: string }) => ({ capabilities: ["completion", "thinking"] });
    embed = async (_opts: unknown) => ({ embeddings: [[0.1]] });
  },
}));

const { LocalProviderLive, THINKING_NUM_PREDICT_ALLOWANCE } = await import("../src/providers/local.js");
const { resolveStructuredThinking, _resetLocalProviderCachesForTesting } = await import("../src/providers/ollama-thinking.js");
// Process-global capability caches leak across files in one `bun test` run.
beforeEach(() => _resetLocalProviderCachesForTesting());
import { LLMService } from "../src/llm-service.js";
import { LLMConfig } from "../src/llm-config.js";
import { makeLLMConfig } from "./helpers/llm-config.js";

const makeConfig = (overrides: Partial<{ thinking: boolean }> = {}) =>
  Layer.succeed(
    LLMConfig,
    makeLLMConfig({
      defaultProvider: "ollama",
      defaultModel: "qwen3:4b",
      ollamaEndpoint: "http://localhost:11434",
      ...overrides,
    }),
  );

const Answer = Schema.Struct({ answer: Schema.String });

type LogRecord = { readonly message: string; readonly event: string | undefined };

const runStructured = async (
  request: {
    readonly model: string;
    readonly maxTokens?: number;
    readonly thinking?: boolean;
    readonly purpose?: "think" | "plan" | "synthesize" | "extract" | "classify" | "verify";
  },
  configLayer = makeConfig(),
): Promise<LogRecord[]> => {
  chatCalls.length = 0;
  const logs: LogRecord[] = [];
  const capture = Logger.make(({ message, annotations }) => {
    const event = Option.getOrUndefined(HashMap.get(annotations, "event"));
    logs.push({
      message: Array.isArray(message) ? message.map(String).join(" ") : String(message),
      event: typeof event === "string" ? event : undefined,
    });
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.completeStructured({
        messages: [{ role: "user", content: "plan" }],
        outputSchema: Answer,
        ...request,
      });
    }).pipe(
      Effect.provide(LocalProviderLive.pipe(Layer.provide(configLayer))),
      Effect.provide(Logger.replace(Logger.defaultLogger, capture)),
      Logger.withMinimumLogLevel(LogLevel.All),
    ),
  );
  return logs;
};

const optionsOf = (call: Record<string, unknown> | undefined) =>
  call?.options as { num_predict?: number } | undefined;

const suppressed = (logs: LogRecord[]) =>
  logs.filter((l) => l.event === "structured-thinking-suppressed");

describe("local completeStructured — thinking cap (H3 2026-11-06)", () => {
  it("thinking-capable model, thinking unset → think:false and num_predict exactly maxTokens", async () => {
    const logs = await runStructured({ model: "qwen3:4b", maxTokens: 4096 });
    expect(chatCalls.length).toBe(1);
    expect(chatCalls[0]?.think).toBe(false);
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(4096);
    expect(suppressed(logs).length).toBe(1);
  }, 15000);

  it("explicit request thinking:true → think:true and the thinking allowance (opt-in honored)", async () => {
    const logs = await runStructured({ model: "qwen3:4b", maxTokens: 4096, thinking: true });
    expect(chatCalls[0]?.think).toBe(true);
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(4096 + THINKING_NUM_PREDICT_ALLOWANCE);
    expect(suppressed(logs).length).toBe(0);
  }, 15000);

  it("config thinking:true → think:true and the allowance; request thinking:false wins over it", async () => {
    await runStructured({ model: "qwen3:4b", maxTokens: 4096 }, makeConfig({ thinking: true }));
    expect(chatCalls[0]?.think).toBe(true);
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(4096 + THINKING_NUM_PREDICT_ALLOWANCE);

    const logs = await runStructured({ model: "qwen3:4b", maxTokens: 4096, thinking: false }, makeConfig({ thinking: true }));
    expect(chatCalls[0]?.think).toBe(false);
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(4096);
    // Caller asked for off explicitly: not a default suppression.
    expect(suppressed(logs).length).toBe(0);
  }, 15000);

  it("non-thinking model (cogito:14b static entry) → no think key, num_predict unchanged, no log", async () => {
    const logs = await runStructured({ model: "cogito:14b", maxTokens: 4096 });
    expect(Object.keys(chatCalls[0] ?? {})).not.toContain("think");
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(4096);
    expect(suppressed(logs).length).toBe(0);
  }, 15000);

  it("utility purposes (extract/classify/verify) suppress thinking + allowance even when config.thinking is true", async () => {
    for (const purpose of ["extract", "classify", "verify"] as const) {
      await runStructured({ model: "qwen3:4b", maxTokens: 512, purpose }, makeConfig({ thinking: true }));
      expect(chatCalls.length).toBe(1);
      expect(chatCalls[0]?.think).toBe(false);
      expect(optionsOf(chatCalls[0])?.num_predict).toBe(512);
    }
    // Explicit per-call thinking:true still overrides.
    await runStructured({ model: "qwen3:4b", maxTokens: 512, purpose: "extract", thinking: true }, makeConfig({ thinking: true }));
    expect(chatCalls[0]?.think).toBe(true);
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(512 + THINKING_NUM_PREDICT_ALLOWANCE);
  }, 15000);
});

describe("ollama-thinking seam — resolveStructuredThinking (direct import)", () => {
  const showCapable = { show: async () => ({ capabilities: ["completion", "thinking"] }) };
  const showIncapable = { show: async () => ({ capabilities: ["completion"] }) };

  it("unset → false on a capable model (defaults thinking off for structured output)", async () => {
    expect(await resolveStructuredThinking(showCapable, "seam-structured-capable", undefined)).toBe(false);
  });

  it("unset → undefined (omit) on a non-capable model", async () => {
    expect(await resolveStructuredThinking(showIncapable, "seam-structured-incapable", undefined)).toBeUndefined();
  });

  it("explicit true → true on a capable model; explicit false → false", async () => {
    expect(await resolveStructuredThinking(showCapable, "seam-structured-optin", true)).toBe(true);
    expect(await resolveStructuredThinking(showCapable, "seam-structured-optout", false)).toBe(false);
  });
});

const runComplete = async (
  request: {
    readonly model: string;
    readonly maxTokens?: number;
    readonly thinking?: boolean;
    readonly purpose?: "think" | "plan" | "synthesize" | "extract" | "classify" | "verify";
  },
  configLayer = makeConfig(),
): Promise<void> => {
  chatCalls.length = 0;
  await Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({
        messages: [{ role: "user", content: "hi" }],
        ...request,
      });
    }).pipe(Effect.provide(LocalProviderLive.pipe(Layer.provide(configLayer)))),
  );
};

describe("local complete — utility thinking cap (Wave 7b)", () => {
  it("utility purposes (extract/classify/verify) on thinking-capable model send think:false and exact num_predict === maxTokens", async () => {
    for (const purpose of ["extract", "classify", "verify"] as const) {
      await runComplete({ model: "qwen3:4b", maxTokens: 2048, purpose });
      expect(chatCalls.length).toBe(1);
      expect(chatCalls[0]?.think).toBe(false);
      expect(optionsOf(chatCalls[0])?.num_predict).toBe(2048);
    }
  }, 15000);

  it("utility purpose stays think:false + exact num_predict even when config.thinking is true", async () => {
    await runComplete({ model: "qwen3:4b", maxTokens: 2048, purpose: "extract" }, makeConfig({ thinking: true }));
    expect(chatCalls[0]?.think).toBe(false);
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(2048);
  }, 15000);

  it("explicit request.thinking:true on utility purpose honors opt-in + headroom", async () => {
    await runComplete({ model: "qwen3:4b", maxTokens: 2048, purpose: "extract", thinking: true });
    expect(chatCalls[0]?.think).toBe(true);
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(2048 + THINKING_NUM_PREDICT_ALLOWANCE);
  }, 15000);

  it("utility purpose on non-thinking model omits think key and keeps exact num_predict", async () => {
    await runComplete({ model: "cogito:14b", maxTokens: 2048, purpose: "extract" });
    expect(Object.keys(chatCalls[0] ?? {})).not.toContain("think");
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(2048);
  }, 15000);

  it("explicit request.thinking:false on main reasoning turn sends think:false and exact num_predict", async () => {
    await runComplete({ model: "qwen3:4b", maxTokens: 2048, purpose: "think", thinking: false }, makeConfig({ thinking: true }));
    expect(chatCalls[0]?.think).toBe(false);
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(2048);
  }, 15000);

  it("main reasoning turns (think/plan/synthesize/unset) preserve default thinking + headroom", async () => {
    for (const purpose of ["think", "plan", "synthesize", undefined] as const) {
      await runComplete({ model: "qwen3:4b", maxTokens: 2048, purpose });
      expect(Object.keys(chatCalls[0] ?? {})).not.toContain("think");
      expect(optionsOf(chatCalls[0])?.num_predict).toBe(2048 + THINKING_NUM_PREDICT_ALLOWANCE);
    }
    await runComplete({ model: "qwen3:4b", maxTokens: 2048, purpose: "think" }, makeConfig({ thinking: true }));
    expect(chatCalls[0]?.think).toBe(true);
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(2048 + THINKING_NUM_PREDICT_ALLOWANCE);
  }, 15000);
});

describe("local stream — utility thinking suppression", () => {
  const runStream = async (
    request: {
      readonly model: string;
      readonly maxTokens?: number;
      readonly thinking?: boolean;
      readonly purpose?: "think" | "plan" | "synthesize" | "extract" | "classify" | "verify";
    },
    configLayer = makeConfig(),
  ): Promise<void> => {
    chatCalls.length = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({
          messages: [{ role: "user", content: "hi" }],
          ...request,
        });
        yield* Stream.runCollect(stream);
      }).pipe(Effect.provide(LocalProviderLive.pipe(Layer.provide(configLayer)))),
    );
  };

  it("utility purposes (extract/classify/verify) and explicit thinking:false send think:false and bounded num_predict", async () => {
    for (const purpose of ["extract", "classify", "verify"] as const) {
      await runStream({ model: "qwen3:4b", maxTokens: 512, purpose }, makeConfig({ thinking: true }));
      expect(chatCalls.length).toBe(1);
      expect(chatCalls[0]?.think).toBe(false);
      expect(optionsOf(chatCalls[0])?.num_predict).toBe(512);
    }
    await runStream({ model: "qwen3:4b", maxTokens: 512, purpose: "think", thinking: false }, makeConfig({ thinking: true }));
    expect(chatCalls[0]?.think).toBe(false);
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(512);
  }, 15000);

  it("two-phase num_predict on local-tier thinking model (qwen3:4b) without explicit maxTokens: 1536 with tools, 4096 final/no-tools", async () => {
    const tools = [{ name: "file-read", description: "read a file", inputSchema: { type: "object", properties: {} } }];

    chatCalls.length = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({ messages: [{ role: "user", content: "hi" }], model: "qwen3:4b", tools });
      }).pipe(Effect.provide(LocalProviderLive.pipe(Layer.provide(makeConfig())))),
    );
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(1536);

    chatCalls.length = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({ messages: [{ role: "user", content: "hi" }], model: "qwen3:4b", tools, purpose: "synthesize" });
      }).pipe(Effect.provide(LocalProviderLive.pipe(Layer.provide(makeConfig())))),
    );
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(4096);

    chatCalls.length = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }], model: "qwen3:4b", tools });
        yield* Stream.runCollect(s);
      }).pipe(Effect.provide(LocalProviderLive.pipe(Layer.provide(makeConfig())))),
    );
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(1536);

    chatCalls.length = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }], model: "qwen3:4b" });
        yield* Stream.runCollect(s);
      }).pipe(Effect.provide(LocalProviderLive.pipe(Layer.provide(makeConfig())))),
    );
    expect(optionsOf(chatCalls[0])?.num_predict).toBe(4096);
  }, 15000);
});

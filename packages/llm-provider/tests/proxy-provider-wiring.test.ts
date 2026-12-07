// Each provider hands its SDK client a proxy fetch when HTTPS_PROXY/HTTP_PROXY
// is set, and constructs it exactly as before when they are unset (GitHub #304).
// SDK modules are mocked to capture constructor options; no network.
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from "bun:test";
import { Effect, Layer } from "effect";

const realAnthropic = { ...(await import("@anthropic-ai/sdk")) };
const realOpenAI = { ...(await import("openai")) };
const realOllama = { ...(await import("ollama")) };
afterAll(() => {
  mock.module("@anthropic-ai/sdk", () => realAnthropic);
  mock.module("openai", () => realOpenAI);
  mock.module("ollama", () => realOllama);
});

type CtorOpts = Record<string, unknown> | undefined;
let anthropicOpts: CtorOpts;
let openaiOpts: CtorOpts;
let ollamaOpts: CtorOpts;

const boom = async (): Promise<never> => {
  throw new TypeError("stop after construction");
};

mock.module("@anthropic-ai/sdk", () => ({
  default: class MockAnthropic {
    constructor(opts?: Record<string, unknown>) {
      anthropicOpts = opts;
    }
    messages = { create: boom, stream: boom };
  },
}));
mock.module("openai", () => ({
  default: class MockOpenAI {
    constructor(opts?: Record<string, unknown>) {
      openaiOpts = opts;
    }
    chat = { completions: { create: boom } };
    embeddings = { create: boom };
  },
}));
mock.module("ollama", () => ({
  Ollama: class MockOllama {
    constructor(opts?: Record<string, unknown>) {
      ollamaOpts = opts;
    }
    chat = boom;
    show = boom;
    ps = boom;
    embed = boom;
  },
}));

type Index = typeof import("../src/index.js");
let idx: Index;
beforeAll(async () => {
  idx = await import("../src/index.js");
});

const PROXY_VARS = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy"] as const;
const saved = Object.fromEntries(PROXY_VARS.map((k) => [k, process.env[k]]));
const clearProxyEnv = () => {
  for (const k of PROXY_VARS) delete process.env[k];
};
afterEach(() => {
  clearProxyEnv();
  for (const k of PROXY_VARS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

const baseConfig = (provider: "anthropic" | "openai" | "ollama") =>
  idx.LLMConfig.of({
    defaultProvider: provider,
    defaultModel: provider === "anthropic" ? "claude-opus-4-8" : provider === "openai" ? "gpt-4o" : "cogito:14b",
    anthropicApiKey: "test-key",
    openaiApiKey: "test-key",
    ollamaEndpoint: "http://localhost:11434",
    defaultMaxTokens: 256,
    defaultTemperature: 0.5,
    maxRetries: 0,
    timeoutMs: 5_000,
    embeddingConfig: { model: "text-embedding-3-small", dimensions: 8, provider: "openai", batchSize: 10 },
  });

/** Fresh provider layer + one complete() (it fails after SDK construction). */
const drive = (provider: "anthropic" | "openai" | "ollama") => {
  const live =
    provider === "anthropic" ? idx.AnthropicProviderLive : provider === "openai" ? idx.OpenAIProviderLive : idx.LocalProviderLive;
  return Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* idx.LLMService;
      return yield* Effect.exit(llm.complete({ messages: [{ role: "user", content: "hi" }] }));
    }).pipe(Effect.provide(Layer.provide(live, Layer.succeed(idx.LLMConfig, baseConfig(provider))))),
  );
};

const reset = () => {
  anthropicOpts = undefined;
  openaiOpts = undefined;
  ollamaOpts = undefined;
};

describe("provider SDK clients and proxy env", () => {
  it("unset env: no fetch option on any client (construction unchanged)", async () => {
    clearProxyEnv();
    reset();
    await drive("anthropic");
    await drive("openai");
    expect(anthropicOpts).toBeDefined();
    expect(openaiOpts).toBeDefined();
    expect("fetch" in (anthropicOpts ?? {})).toBe(false);
    expect("fetch" in (openaiOpts ?? {})).toBe(false);
    // Ollama's per-request signal wrapper is separate (ollamaSdkFetch tests).
  });

  it("HTTPS_PROXY set: anthropic gets a fetch", async () => {
    clearProxyEnv();
    process.env.HTTPS_PROXY = "http://127.0.0.1:3128";
    reset();
    await drive("anthropic");
    expect(typeof anthropicOpts?.fetch).toBe("function");
  });

  it("HTTPS_PROXY set: openai gets a fetch and keeps apiKey", async () => {
    clearProxyEnv();
    process.env.https_proxy = "http://127.0.0.1:3128";
    reset();
    await drive("openai");
    expect(typeof openaiOpts?.fetch).toBe("function");
    expect(openaiOpts?.apiKey).toBe("test-key");
  });

  it("HTTP_PROXY set: ollama gets a fetch and keeps host", async () => {
    clearProxyEnv();
    process.env.HTTP_PROXY = "http://127.0.0.1:3128";
    reset();
    await drive("ollama");
    expect(typeof ollamaOpts?.fetch).toBe("function");
    expect(ollamaOpts?.host).toBe("http://localhost:11434");
  });
});

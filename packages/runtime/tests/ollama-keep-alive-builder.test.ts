// Run: bun test packages/runtime/tests/ollama-keep-alive-builder.test.ts --timeout 20000
//
// `.withProvider("ollama", { keepAlive })` controls how long Ollama keeps the
// model loaded between calls. The value threads:
//   builder._providerConfig.keepAlive              (withers/identity-surface.ts)
//     → RuntimeOptions.providerConfig.keepAlive    (runtime-construction → createRuntime)
//     → createLLMProviderLayer(..., { ollamaKeepAlive })  (runtime.ts)
//     → LLMConfig.ollamaKeepAlive → `keep_alive` on every Ollama chat request
// and is recorded in the run-started config as `builder.ollamaKeepAlive`.
// No live model: the `ollama` SDK is module-mocked and the build-time
// reachability probe (`GET /api/tags`) is answered by a stubbed fetch.

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

// Bun module mocks are process-global and leak across test FILES. Capture the
// real module and re-install it in afterAll so later files hit the real SDK.
const realOllamaModule = { ...(await import("ollama")) };
afterAll(() => {
  mock.module("ollama", () => realOllamaModule);
});

type ChatOpts = { readonly stream?: boolean; readonly keep_alive?: string | number };

const sentKeepAlive: Array<string | number | undefined> = [];

const finalMessage = () => ({
  model: "keepalive-probe:1b",
  message: { role: "assistant", content: "Done.", tool_calls: undefined },
  done: true,
  done_reason: "stop",
  prompt_eval_count: 10,
  eval_count: 5,
});

mock.module("ollama", () => ({
  Ollama: class MockOllama {
    constructor(_opts?: { host?: string }) {}
    chat = async (opts: ChatOpts) => {
      sentKeepAlive.push(opts.keep_alive);
      if (!opts.stream) return finalMessage();
      return {
        abort: () => {},
        [Symbol.asyncIterator]: async function* () {
          yield { message: { role: "assistant", content: "Done." }, done: false };
          yield { ...finalMessage(), message: { role: "assistant", content: "" } };
        },
      };
    };
    embed = async () => ({ embeddings: [[0.1]] });
    show = async () => ({ template: "default", capabilities: [] });
    list = async () => ({ models: [] });
  },
}));

const { ReactiveAgentBuilder, ReactiveAgents } = await import("../src/index.js");
const { asBuilderState } = await import("../src/builder/withers/_state.js");
const { buildRunConfigSnapshot } = await import("../src/engine/execute-run-config.js");
const { buildLightRuntimeConfig } = await import("../src/runtime.js");
const { makeRuntimeConfig } = await import("../src/testing/index.js");

const realFetch = globalThis.fetch;
beforeEach(() => {
  sentKeepAlive.length = 0;
  // Answer only the build-time reachability probe; anything else is a bug here.
  const probe = async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/tags")) return Response.json({ models: [] });
    return Response.json({ error: `unexpected fetch ${url}` }, { status: 500 });
  };
  globalThis.fetch = Object.assign(probe, { preconnect: realFetch.preconnect });
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const runOnce = async (builder: InstanceType<typeof ReactiveAgentBuilder>) => {
  const agent = await builder.withModel("keepalive-probe:1b").withMaxIterations(2).build();
  try {
    await agent.run("Say done.");
  } finally {
    await agent.dispose();
  }
};

describe(".withProvider(\"ollama\", { keepAlive })", () => {
  it("stores keepAlive on the provider config slot", () => {
    const builder = ReactiveAgents.create().withProvider("ollama", { keepAlive: "30m" });
    expect(asBuilderState(builder)._providerConfig?.keepAlive).toBe("30m");
  });

  it("reaches createLLMProviderLayer: every Ollama request carries the builder value", async () => {
    await runOnce(ReactiveAgents.create().withProvider("ollama", { keepAlive: "30m" }));
    expect(sentKeepAlive.length).toBeGreaterThan(0);
    expect(new Set(sentKeepAlive)).toEqual(new Set(["30m"]));
  });

  it("numeric keepAlive (seconds, 0, -1) passes through unchanged", async () => {
    await runOnce(ReactiveAgents.create().withProvider("ollama", { keepAlive: -1 }));
    expect(sentKeepAlive.length).toBeGreaterThan(0);
    expect(new Set(sentKeepAlive)).toEqual(new Set([-1]));
  });

  it("without keepAlive the provider default (\"5m\") is sent", async () => {
    await runOnce(ReactiveAgents.create().withProvider("ollama"));
    expect(sentKeepAlive.length).toBeGreaterThan(0);
    expect(new Set(sentKeepAlive)).toEqual(new Set(["5m"]));
  });

  it("is recorded in run-started config as builder.ollamaKeepAlive", () => {
    const snap = (config: ReturnType<typeof makeRuntimeConfig>) =>
      buildRunConfigSnapshot({ config, provider: "ollama", model: "m", lean: false, env: {} });
    expect(snap(makeRuntimeConfig({ ollamaKeepAlive: "30m" })).builder["ollamaKeepAlive"]).toBe("30m");
    expect(snap(makeRuntimeConfig()).builder).not.toHaveProperty("ollamaKeepAlive");
  });

  it("the light runtime (createLightRuntime) carries providerConfig.keepAlive into its engine config", () => {
    const config = buildLightRuntimeConfig({ agentId: "light", provider: "ollama", providerConfig: { keepAlive: "1h" } });
    expect(config.ollamaKeepAlive).toBe("1h");
  });
});

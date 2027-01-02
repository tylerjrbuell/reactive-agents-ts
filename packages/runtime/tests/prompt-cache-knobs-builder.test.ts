// Run: bun test packages/runtime/tests/prompt-cache-knobs-builder.test.ts --timeout 20000
//
// `.withProvider(name, { openaiPromptCacheKey | anthropicCacheTtl })` threads:
//   builder._providerConfig                         (withers/identity-surface.ts)
//     -> RuntimeOptions.providerConfig               (runtime-construction -> createRuntime)
//     -> providerModelParams -> createLLMProviderLayer modelParams (runtime.ts)
//     -> LLMConfig -> `prompt_cache_key` (OpenAI) / `cache_control.ttl` (Anthropic) on the wire
// No live model: both vendor SDKs are module-mocked and capture the request body.

import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";

// Bun module mocks are process-global; restore the real SDKs after this file.
const realOpenAI = { ...(await import("openai")) };
const realAnthropic = { ...(await import("@anthropic-ai/sdk")) };
afterAll(() => {
  mock.module("openai", () => realOpenAI);
  mock.module("@anthropic-ai/sdk", () => realAnthropic);
});

type Body = Record<string, unknown> & { readonly stream?: boolean };
const openaiBodies: Body[] = [];
const anthropicBodies: Record<string, unknown>[] = [];

async function* openaiChunks() {
  yield { choices: [{ delta: { content: "Done." }, finish_reason: "stop" }] };
}

mock.module("openai", () => ({
  default: class MockOpenAI {
    chat = {
      completions: {
        create: async (body: Body) => {
          openaiBodies.push(body);
          if (body.stream) return openaiChunks();
          return {
            choices: [{ message: { content: "Done.", role: "assistant", tool_calls: undefined }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            model: "gpt-4o",
          };
        },
      },
    };
    embeddings = { create: async () => ({ data: [] }) };
  },
}));

const anthropicResponse = {
  id: "msg_test",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "Done." }],
  model: "claude-sonnet-4-6",
  stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 5 },
};

mock.module("@anthropic-ai/sdk", () => ({
  default: class MockAnthropic {
    messages = {
      create: async (opts: Record<string, unknown>) => {
        anthropicBodies.push(opts);
        return anthropicResponse;
      },
      stream: (opts: Record<string, unknown>) => {
        anthropicBodies.push(opts);
        const obj: { on: (event: string, cb: (m: unknown) => void) => unknown } = {
          on(event, cb) {
            if (event === "finalMessage") setTimeout(() => cb(anthropicResponse), 0);
            return obj;
          },
        };
        return obj;
      },
    };
  },
}));

const {
  ReactiveAgentBuilder,
  ReactiveAgents,
  ModelOptionError,
  agentConfigToAgentSpec,
  agentConfigFromAgentSpec,
  agentConfigToBuilder,
} = await import("../src/index.js");
const { Effect } = await import("effect");
const { asBuilderState } = await import("../src/builder/withers/_state.js");
const { providerModelParams } = await import("../src/provider-config.js");

beforeEach(() => {
  openaiBodies.length = 0;
  anthropicBodies.length = 0;
});

const runOnce = async (builder: InstanceType<typeof ReactiveAgentBuilder>, model: string) => {
  const agent = await builder.withModel(model).withMaxIterations(2).build();
  try {
    await agent.run("Say done.");
  } finally {
    await agent.dispose();
  }
};

describe(".withProvider prompt-cache knobs", () => {
  it("stores both knobs on the provider config slot", () => {
    const state = asBuilderState(
      ReactiveAgents.create().withProvider("openai", { apiKey: "k", openaiPromptCacheKey: "tenant-1" }),
    );
    expect(state._providerConfig?.openaiPromptCacheKey).toBe("tenant-1");
    const anthropic = asBuilderState(ReactiveAgents.create().withProvider("anthropic", { apiKey: "k", anthropicCacheTtl: "1h" }));
    expect(anthropic._providerConfig?.anthropicCacheTtl).toBe("1h");
  });

  it("providerModelParams maps set fields and leaves unset ones undefined", () => {
    const set = providerModelParams({ openaiPromptCacheKey: "k1", anthropicCacheTtl: "1h" });
    expect(set.openaiPromptCacheKey).toBe("k1");
    expect(set.anthropicCacheTtl).toBe("1h");
    const unset = providerModelParams({});
    expect(unset.openaiPromptCacheKey).toBeUndefined();
    expect(unset.anthropicCacheTtl).toBeUndefined();
    expect(providerModelParams(undefined).anthropicCacheTtl).toBeUndefined();
  });

  it("OpenAI: openaiPromptCacheKey reaches every request as prompt_cache_key", async () => {
    await runOnce(ReactiveAgents.create().withProvider("openai", { apiKey: "test-key", openaiPromptCacheKey: "tenant-1" }), "gpt-4o");
    expect(openaiBodies.length).toBeGreaterThan(0);
    expect(new Set(openaiBodies.map((b) => b["prompt_cache_key"]))).toEqual(new Set(["tenant-1"]));
  });

  it("OpenAI: unset auto-derives a stable prompt_cache_key across requests", async () => {
    await runOnce(ReactiveAgents.create().withProvider("openai", { apiKey: "test-key" }), "gpt-4o");
    await runOnce(ReactiveAgents.create().withProvider("openai", { apiKey: "test-key" }), "gpt-4o");
    expect(openaiBodies.length).toBeGreaterThanOrEqual(2);
    const keys = openaiBodies.map((b) => b["prompt_cache_key"]);
    for (const key of keys) {
      expect(typeof key).toBe("string");
      expect(key as string).toMatch(/^ra_[0-9a-f]{32}$/);
    }
    expect(new Set(keys).size).toBe(1);
  });

  it("OpenAI: explicit empty openaiPromptCacheKey omits prompt_cache_key", async () => {
    await runOnce(ReactiveAgents.create().withProvider("openai", { apiKey: "test-key", openaiPromptCacheKey: "" }), "gpt-4o");
    expect(openaiBodies.length).toBeGreaterThan(0);
    for (const b of openaiBodies) expect(b).not.toHaveProperty("prompt_cache_key");
  });

  it("Anthropic: anthropicCacheTtl 1h reaches cache_control.ttl", async () => {
    await runOnce(ReactiveAgents.create().withProvider("anthropic", { apiKey: "test-key", anthropicCacheTtl: "1h" }), "claude-sonnet-4-6");
    expect(anthropicBodies.length).toBeGreaterThan(0);
    for (const b of anthropicBodies) expect(b["cache_control"]).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("Anthropic: unset keeps the default ephemeral cache_control", async () => {
    await runOnce(ReactiveAgents.create().withProvider("anthropic", { apiKey: "test-key" }), "claude-sonnet-4-6");
    expect(anthropicBodies.length).toBeGreaterThan(0);
    for (const b of anthropicBodies) expect(b["cache_control"]).toEqual({ type: "ephemeral" });
  });

  it("Anthropic: .withModel({ model, cacheTtl: '1h' }) and (model, { cacheTtl: '1h' }) reach cache_control.ttl", async () => {
    const viaObject = await ReactiveAgents.create()
      .withModel({ model: "claude-sonnet-4-6", cacheTtl: "1h" })
      .withProvider("anthropic", { apiKey: "test-key" })
      .withMaxIterations(2)
      .build();
    try {
      await viaObject.run("Say done.");
    } finally {
      await viaObject.dispose();
    }
    expect(anthropicBodies.length).toBeGreaterThan(0);
    for (const b of anthropicBodies) expect(b["cache_control"]).toEqual({ type: "ephemeral", ttl: "1h" });

    anthropicBodies.length = 0;
    const viaTwoArg = await ReactiveAgents.create()
      .withProvider("anthropic", { apiKey: "test-key" })
      .withModel("claude-sonnet-4-6", { cacheTtl: "1h" })
      .withMaxIterations(2)
      .build();
    try {
      await viaTwoArg.run("Say done.");
    } finally {
      await viaTwoArg.dispose();
    }
    expect(anthropicBodies.length).toBeGreaterThan(0);
    for (const b of anthropicBodies) expect(b["cache_control"]).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("round-trips cacheTtl through AgentConfig and portable Open Agent Spec files", async () => {
    const config = ReactiveAgents.create()
      .withProvider("anthropic")
      .withModel({ model: "claude-sonnet-4-6", cacheTtl: "1h" })
      .toConfig();
    expect(config.cacheTtl).toBe("1h");

    const spec = agentConfigToAgentSpec(config);
    const imported = await Effect.runPromise(agentConfigFromAgentSpec(spec));
    expect(imported.config.cacheTtl).toBe("1h");

    const rebuilt = await (await agentConfigToBuilder(imported.config))
      .withProvider("anthropic", { apiKey: "test-key" })
      .withMaxIterations(2)
      .build();
    try {
      await rebuilt.run("Say done.");
    } finally {
      await rebuilt.dispose();
    }
    expect(anthropicBodies.length).toBeGreaterThan(0);
    for (const b of anthropicBodies) expect(b["cache_control"]).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("rejects an invalid cacheTtl value with ModelOptionError", () => {
    expect(() =>
      ReactiveAgents.create().withModel("claude-sonnet-4-6", { cacheTtl: "2h" as "1h" }),
    ).toThrow(ModelOptionError);
  });
});

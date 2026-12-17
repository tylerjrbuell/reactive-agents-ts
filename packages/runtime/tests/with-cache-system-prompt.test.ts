// Run: bun run repo test packages/runtime/tests/with-cache-system-prompt.test.ts
//
// `.withModel({ model, cacheSystemPrompt: true })` (GH #378) threads, as a sibling of `cacheTtl`:
//   builder._providerConfig.cacheSystemPrompt (applyModelParams)
//     -> providerModelParams -> ProviderModelParams.cacheSystemPrompt
//     -> LLMConfig.cacheSystemPrompt -> system block `cache_control` on the Anthropic wire
// There is no top-level wither (builder-wither-ratchet). Opt-in only: the write
// premium for volatile system prompts is unmeasured.
// No live model: the Anthropic SDK is module-mocked and captures the request body.

import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";

// Bun module mocks are process-global; restore the real SDK after this file.
const realAnthropic = { ...(await import("@anthropic-ai/sdk")) };
afterAll(() => {
  mock.module("@anthropic-ai/sdk", () => realAnthropic);
});

const anthropicBodies: Record<string, unknown>[] = [];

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

const { ReactiveAgents, agentConfigFromJSON, agentConfigToJSON, agentConfigToBuilder } = await import("../src/index.js");

beforeEach(() => {
  anthropicBodies.length = 0;
});

type Builder = ReturnType<typeof ReactiveAgents.create>;

const systemBlocksSent = async (configure: (b: Builder) => Builder): Promise<readonly unknown[]> => {
  const agent = await configure(ReactiveAgents.create().withProvider("anthropic", { apiKey: "test-key" }))
    .withMaxIterations(2)
    .build();
  try {
    await agent.run("Say done.");
  } finally {
    await agent.dispose();
  }
  expect(anthropicBodies.length).toBeGreaterThan(0);
  return anthropicBodies.map((b) => b["system"]);
};

const hasMarker = (system: unknown): boolean =>
  Array.isArray(system) &&
  system.some((blk) => typeof blk === "object" && blk !== null && "cache_control" in blk);

describe("withModel({ cacheSystemPrompt })", () => {
  it("wire: opted in -> the system prompt carries a cache breakpoint", async () => {
    const systems = await systemBlocksSent((b) => b.withModel({ model: "claude-sonnet-4-6", cacheSystemPrompt: true }));
    for (const s of systems) expect(hasMarker(s)).toBe(true);
  });

  it("wire: set before withProvider still reaches the wire", async () => {
    const agent = await ReactiveAgents.create()
      .withModel({ model: "claude-sonnet-4-6", cacheSystemPrompt: true })
      .withProvider("anthropic", { apiKey: "test-key" })
      .withMaxIterations(2)
      .build();
    try {
      await agent.run("Say done.");
    } finally {
      await agent.dispose();
    }
    for (const b of anthropicBodies) expect(hasMarker(b["system"])).toBe(true);
  });

  it("wire: not set -> default off, system stays unmarked", async () => {
    const systems = await systemBlocksSent((b) => b.withModel("claude-sonnet-4-6"));
    for (const s of systems) expect(hasMarker(s)).toBe(false);
  });

  it("wire: explicit false -> off", async () => {
    const systems = await systemBlocksSent((b) => b.withModel({ model: "claude-sonnet-4-6", cacheSystemPrompt: false }));
    for (const s of systems) expect(hasMarker(s)).toBe(false);
  });

  it("rejects a non-boolean value", () => {
    // @ts-expect-error cacheSystemPrompt is boolean; the runtime guard rejects a string from untyped callers.
    expect(() => ReactiveAgents.create().withModel({ model: "m", cacheSystemPrompt: "yes" })).toThrow(/cacheSystemPrompt/);
  });

  it("toConfig/JSON/replay round-trip via withModel", async () => {
    const cfg = agentConfigFromJSON(
      agentConfigToJSON(
        ReactiveAgents.create()
          .withProvider("anthropic")
          .withModel({ model: "claude-sonnet-4-6", cacheSystemPrompt: true })
          .toConfig(),
      ),
    );
    expect(cfg.cacheSystemPrompt).toBe(true);
    const rebuilt = (await agentConfigToBuilder(cfg)).toConfig();
    expect(rebuilt.cacheSystemPrompt).toBe(true);
    expect(rebuilt).toEqual(cfg);
  });

  it("toConfig omits the key when not set; keeps explicit false", () => {
    expect(ReactiveAgents.create().withProvider("anthropic").toConfig()).not.toHaveProperty("cacheSystemPrompt");
    expect(
      ReactiveAgents.create().withModel({ model: "m", cacheSystemPrompt: false }).toConfig().cacheSystemPrompt,
    ).toBe(false);
  });
});

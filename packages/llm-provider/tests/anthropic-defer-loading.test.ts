// Run: bun test packages/llm-provider/tests/anthropic-defer-loading.test.ts --timeout 15000
//
// Native Anthropic tool search: a tool that opts in via `deferLoading: true`
// is sent with `defer_loading: true`; tools that do not opt in serialize
// byte-identically to before. `tool_reference` blocks in a response are
// surfaced as `toolReferences` (names kept verbatim) and never become
// executable tool calls, on both complete() and stream().
import { describe, it, expect, mock, beforeAll, afterAll } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import type { StreamEvent } from "../src/types.js";
import { toAnthropicDeferrableTool as toAnthropicTool, toAnthropicTool as bedrockSharedTool } from "../src/providers/anthropic.js";

const realAnthropicSdk = { ...(await import("@anthropic-ai/sdk")) };
afterAll(() => {
  mock.module("@anthropic-ai/sdk", () => realAnthropicSdk);
});

let responseContent: unknown[] = [];
const captured: { create: Record<string, unknown>[]; stream: Record<string, unknown>[] } = {
  create: [],
  stream: [],
};

const finalMessage = () => ({
  id: "msg_test",
  type: "message",
  role: "assistant",
  content: responseContent,
  model: "claude-sonnet-4-6",
  stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 5 },
});

const makeMockStream = () => {
  const obj: { on: (event: string, cb: (m: unknown) => void) => unknown } = {
    on(event, cb) {
      if (event === "finalMessage") setTimeout(() => cb(finalMessage()), 5);
      return obj;
    },
  };
  return obj;
};

mock.module("@anthropic-ai/sdk", () => ({
  default: class MockAnthropic {
    messages = {
      create: mock(async (body: Record<string, unknown>) => {
        captured.create.push(body);
        return finalMessage();
      }),
      stream: (body: Record<string, unknown>) => {
        captured.stream.push(body);
        return makeMockStream();
      },
    };
  },
}));

import type { LLMService as LLMServiceType } from "../src/index.js";
import type { Layer as EffectLayer } from "effect";

let AnthropicProviderLive: EffectLayer.Layer<LLMServiceType>;
let LLMService: (typeof import("../src/index.js"))["LLMService"];
let LLMConfig: (typeof import("../src/index.js"))["LLMConfig"];

beforeAll(async () => {
  const mod = await import("../src/index.js");
  AnthropicProviderLive = mod.AnthropicProviderLive;
  LLMService = mod.LLMService;
  LLMConfig = mod.LLMConfig;
});

function makeLayer(extra: Record<string, unknown> = {}) {
  const configLayer = Layer.succeed(LLMConfig, {
    provider: "anthropic" as const,
    apiKey: "test-key",
    defaultModel: "claude-sonnet-4-6",
    defaultMaxTokens: 1024,
    defaultTemperature: 0.5,
    pricingRegistry: undefined,
    ...extra,
  });
  return Layer.provide(AnthropicProviderLive, configLayer);
}

const schema = { type: "object", properties: {} };
const PLAIN = { name: "file-read", description: "read", inputSchema: schema };
const DEFERRED = { name: "gh/create-issue", description: "gh", inputSchema: schema, deferLoading: true };
const NOT_DEFERRED = { name: "gh/list", description: "gh", inputSchema: schema, deferLoading: false };
const MESSAGES = [{ role: "user" as const, content: "hi" }];

const runComplete = (tools: readonly (typeof PLAIN | typeof DEFERRED | typeof NOT_DEFERRED)[]) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({ messages: MESSAGES, tools });
    }).pipe(Effect.provide(makeLayer())),
  );

const runStream = (tools: readonly (typeof PLAIN | typeof DEFERRED)[]) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const s = yield* llm.stream({ messages: MESSAGES, tools });
      return Array.from(yield* Stream.runCollect(s)) as StreamEvent[];
    }).pipe(Effect.provide(makeLayer())),
  );

const sentTools = (body: Record<string, unknown> | undefined) =>
  body?.tools as Record<string, unknown>[] | undefined;

describe("toAnthropicTool: defer_loading serialization", () => {
  it("emits defer_loading: true only when deferLoading === true", () => {
    expect(toAnthropicTool(DEFERRED).defer_loading).toBe(true);
    expect("defer_loading" in toAnthropicTool(NOT_DEFERRED)).toBe(false);
    expect("defer_loading" in toAnthropicTool(PLAIN)).toBe(false);
  });

  it("the tool wire shared with Bedrock never carries defer_loading", () => {
    expect("defer_loading" in bedrockSharedTool(DEFERRED)).toBe(false);
  });

  it("a tool without deferLoading serializes byte-identically to before", () => {
    expect(JSON.stringify(toAnthropicTool(PLAIN))).toBe(
      JSON.stringify({
        name: "file-read",
        description: "read",
        input_schema: { type: "object", ...schema },
      }),
    );
    expect(JSON.stringify(toAnthropicTool(NOT_DEFERRED))).not.toContain("defer_loading");
  });
});

describe("Anthropic request wire: defer_loading", () => {
  it("complete(): deferred tool carries defer_loading, others do not", async () => {
    captured.create.length = 0;
    responseContent = [{ type: "text", text: "ok" }];
    await runComplete([PLAIN, DEFERRED]);
    const tools = sentTools(captured.create[0]);
    expect(tools?.[0] && "defer_loading" in tools[0]).toBe(false);
    expect(tools?.[1]?.defer_loading).toBe(true);
  }, 15000);

  it("stream(): deferred tool carries defer_loading, others do not", async () => {
    captured.stream.length = 0;
    responseContent = [{ type: "text", text: "ok" }];
    await runStream([PLAIN, DEFERRED]);
    const tools = sentTools(captured.stream[0]);
    expect(tools?.[0] && "defer_loading" in tools[0]).toBe(false);
    expect(tools?.[1]?.defer_loading).toBe(true);
  }, 15000);

  it("complete()/stream(): no deferred tools -> no defer_loading anywhere on the wire", async () => {
    captured.create.length = 0;
    captured.stream.length = 0;
    responseContent = [{ type: "text", text: "ok" }];
    await runComplete([PLAIN]);
    await runStream([PLAIN]);
    expect(JSON.stringify(captured.create[0]?.tools)).not.toContain("defer_loading");
    expect(JSON.stringify(captured.stream[0]?.tools)).not.toContain("defer_loading");
  }, 15000);
});

describe("Anthropic response: tool_reference blocks", () => {
  const searchResult = {
    type: "tool_search_tool_result",
    tool_use_id: "srvtoolu_1",
    content: {
      type: "tool_search_tool_search_result",
      tool_references: [{ type: "tool_reference", tool_name: "gh/create-issue" }],
    },
  };

  it("complete(): names preserved, never an executable tool call; text intact", async () => {
    responseContent = [
      { type: "text", text: "found it" },
      searchResult,
      { type: "tool_reference", tool_name: "fs/read" },
    ];
    const res = await runComplete([PLAIN]);
    expect(res.toolReferences).toEqual(["gh/create-issue", "fs/read"]);
    expect(res.toolCalls).toBeUndefined();
    expect(res.content).toBe("found it");
  }, 15000);

  it("complete(): tool_use still maps to a tool call next to tool_reference", async () => {
    responseContent = [
      { type: "tool_reference", tool_name: "gh/create-issue" },
      { type: "tool_use", id: "toolu_1", name: "file-read", input: { path: "a" } },
    ];
    const res = await runComplete([PLAIN]);
    expect(res.toolCalls?.map((c) => c.name)).toEqual(["file-read"]);
    expect(res.toolReferences).toEqual(["gh/create-issue"]);
  }, 15000);

  it("complete(): no tool_reference -> no toolReferences field", async () => {
    responseContent = [{ type: "text", text: "plain" }];
    const res = await runComplete([PLAIN]);
    expect("toolReferences" in res).toBe(false);
  }, 15000);

  it("stream(): tool_reference carried on content_complete, no tool_use events", async () => {
    responseContent = [{ type: "text", text: "found it" }, searchResult];
    const events = await runStream([PLAIN]);
    const done = events.find((e) => e.type === "content_complete");
    expect(done?.type === "content_complete" ? done.toolReferences : undefined).toEqual([
      "gh/create-issue",
    ]);
    expect(events.some((e) => e.type === "tool_use_start")).toBe(false);
  }, 15000);

  it("stream(): without tool_reference content_complete has no toolReferences key", async () => {
    responseContent = [{ type: "text", text: "plain" }];
    const events = await runStream([PLAIN]);
    const done = events.find((e) => e.type === "content_complete");
    expect(done && "toolReferences" in done).toBe(false);
  }, 15000);
});

describe("Anthropic defer_loading + hierarchical tools -> system -> messages cache_control ordering", () => {
  const THREAD = [
    { role: "user" as const, content: "task" },
    { role: "assistant" as const, content: "working" },
    { role: "user" as const, content: "volatile tail" },
  ];

  it("complete() & stream(): preserves tools (defer_loading only) -> system (cache_control) -> messages (stable breakpoint) ordering", async () => {
    captured.create.length = 0;
    captured.stream.length = 0;
    responseContent = [{ type: "text", text: "ok" }];
    const layer = makeLayer({ cacheSystemPrompt: true });

    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({
          messages: THREAD,
          systemPrompt: "You are a helpful agent.",
          tools: [PLAIN, DEFERRED],
          stableMessageCount: 2,
        });
        const s = yield* llm.stream({
          messages: THREAD,
          systemPrompt: "You are a helpful agent.",
          tools: [PLAIN, DEFERRED],
          stableMessageCount: 2,
        });
        yield* Stream.runCollect(s);
      }).pipe(Effect.provide(layer)),
    );

    for (const body of [captured.create[0], captured.stream[0]]) {
      expect(body).toBeDefined();
      // Top-level automatic cache_control present
      expect(body!.cache_control).toEqual({ type: "ephemeral" });
      // 1. tools: deferred carries defer_loading: true, neither tool carries per-tool cache_control
      const tools = sentTools(body);
      expect(tools).toHaveLength(2);
      expect("defer_loading" in tools![0]!).toBe(false);
      expect(tools![1]!.defer_loading).toBe(true);
      for (const t of tools!) {
        expect("cache_control" in t).toBe(false);
      }
      // 2. system: explicit cache_control block (follows tools in Anthropic's prefix hierarchy)
      expect(body!.system).toEqual([
        { type: "text", text: "You are a helpful agent.", cache_control: { type: "ephemeral" } },
      ]);
      // 3. messages: stable prefix carries cache_control at index 1, volatile tail untouched
      const msgs = body!.messages as Array<{ role: string; content: unknown }>;
      expect(msgs[1]?.content).toEqual([
        { type: "text", text: "working", cache_control: { type: "ephemeral" } },
      ]);
      expect(msgs[2]).toEqual({ role: "user", content: "volatile tail" });
    }
  }, 15000);
});

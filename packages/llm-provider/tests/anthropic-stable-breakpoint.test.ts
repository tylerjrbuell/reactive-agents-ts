// Run: bun run repo test packages/llm-provider/tests/anthropic-stable-breakpoint.test.ts
//
// GH #355: the automatic top-level cache breakpoint lands on the LAST block,
// which is the volatile request tail the kernel rewrites each iteration, so the
// cache never reads. `stableMessageCount` places an explicit breakpoint on the
// last block of the last stable message. Zero-token request-shape tests.
import { describe, it, expect, mock, beforeAll, afterAll } from "bun:test";
import { Effect, Layer, Schema, Stream } from "effect";

const realAnthropicSdk = { ...(await import("@anthropic-ai/sdk")) };
afterAll(() => {
  mock.module("@anthropic-ai/sdk", () => realAnthropicSdk);
});

let capturedCreateOpts: Record<string, unknown> | null = null;
let capturedStreamOpts: Record<string, unknown> | null = null;

const mockResponse = {
  id: "msg_test",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "ok" }],
  model: "claude-sonnet-4-6",
  stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 5 },
};

const mockCreate = mock(async (opts: unknown) => {
  capturedCreateOpts = opts as Record<string, unknown>;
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
    messages = { create: mockCreate, stream: mockStream };
  },
}));

import type { LLMService as LLMServiceType, LLMMessage } from "../src/index.js";
import type { Layer as EffectLayer } from "effect";

let AnthropicProviderLive: EffectLayer.Layer<LLMServiceType>;
let LLMService: (typeof import("../src/index.js"))["LLMService"];
let LLMConfig: (typeof import("../src/index.js"))["LLMConfig"];
let applyStableBreakpoint: (typeof import("../src/providers/anthropic-messages.js"))["applyStableBreakpoint"];
let toAnthropicMessages: (typeof import("../src/providers/anthropic-messages.js"))["toAnthropicMessages"];

beforeAll(async () => {
  const mod = await import("../src/index.js");
  AnthropicProviderLive = mod.AnthropicProviderLive;
  LLMService = mod.LLMService;
  LLMConfig = mod.LLMConfig;
  const msgs = await import("../src/providers/anthropic-messages.js");
  applyStableBreakpoint = msgs.applyStableBreakpoint;
  toAnthropicMessages = msgs.toAnthropicMessages;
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

const CC = { type: "ephemeral" } as const;

const thread: readonly LLMMessage[] = [
  { role: "user", content: "task" },
  {
    role: "assistant",
    content: [{ type: "tool_use", id: "t1", name: "web-search", input: { q: "x" } }],
  },
  { role: "tool", toolCallId: "t1", toolName: "web-search", content: "result text" },
  { role: "user", content: "volatile tail" },
];

const wireOf = (messages: readonly LLMMessage[]) =>
  toAnthropicMessages(messages, { imageBlocked: undefined }).messages;

type Wire = ReturnType<typeof wireOf>;
const blocksOf = (m: Wire[number]) => (typeof m.content === "string" ? null : m.content);

describe("applyStableBreakpoint (pure helper)", () => {
  const convert = (messages: readonly LLMMessage[]) => wireOf(messages);

  it("string content becomes a text block carrying cache_control", () => {
    const wire = convert(thread);
    const out = applyStableBreakpoint(thread, wire, 1, CC);
    expect(out[0]).toEqual({ role: "user", content: [{ type: "text", text: "task", cache_control: CC }] });
    expect(out.slice(1)).toEqual(wire.slice(1));
  });

  it("tool-role message carries cache_control on the tool_result block", () => {
    const wire = convert(thread);
    const out = applyStableBreakpoint(thread, wire, 3, CC);
    const blocks = blocksOf(out[2]!)!;
    expect(blocks).toEqual([
      { type: "tool_result", tool_use_id: "t1", content: "result text", cache_control: CC },
    ]);
    // tail message untouched
    expect(out[3]).toEqual(wire[3]!);
  });

  it("marks only the LAST block of an array-content message", () => {
    const wire = convert(thread);
    const out = applyStableBreakpoint(thread, wire, 2, CC);
    const blocks = blocksOf(out[1]!)!;
    expect(blocks).toEqual([
      { type: "tool_use", id: "t1", name: "web-search", input: { q: "x" }, cache_control: CC },
    ]);
  });

  it("does not mutate its input", () => {
    const wire = convert(thread);
    const snapshot = JSON.stringify(wire);
    applyStableBreakpoint(thread, wire, 3, CC);
    expect(JSON.stringify(wire)).toBe(snapshot);
  });

  it("skips system messages when mapping the count to wire messages", () => {
    const withSystem: readonly LLMMessage[] = [{ role: "system", content: "sys" }, ...thread];
    const wire = convert(withSystem);
    expect(wire.length).toBe(4);
    // 2 request messages are stable: the system message + "task".
    const out = applyStableBreakpoint(withSystem, wire, 2, CC);
    expect(blocksOf(out[0]!)).toEqual([{ type: "text", text: "task", cache_control: CC }]);
  });

  it("is the identity (same reference) for absent, 0, negative, NaN, n>=length", () => {
    const wire = convert(thread);
    for (const n of [undefined, 0, -1, Number.NaN, thread.length, thread.length + 5]) {
      expect(applyStableBreakpoint(thread, wire, n, CC)).toBe(wire);
    }
  });

  it("boundary n = length-1 marks the message just before the tail", () => {
    const wire = convert(thread);
    const out = applyStableBreakpoint(thread, wire, thread.length - 1, CC);
    expect(blocksOf(out[2]!)![0]).toMatchObject({ type: "tool_result", cache_control: CC });
    expect(JSON.stringify(out[3])).toBe(JSON.stringify(wire[3]));
  });
});

describe("Anthropic stableMessageCount on the wire", () => {
  it("complete(): explicit breakpoint on messages[n-1] plus the top-level one", async () => {
    capturedCreateOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({ messages: thread, stableMessageCount: 3 });
      }).pipe(Effect.provide(makeLayer())),
    );
    const sent = capturedCreateOpts!.messages as Wire;
    expect(capturedCreateOpts!.cache_control).toEqual(CC);
    expect(blocksOf(sent[2]!)![0]).toMatchObject({ type: "tool_result", cache_control: CC });
    expect(JSON.stringify(sent[3])).toBe(JSON.stringify(wireOf(thread)[3]));
  });

  it("complete(): absent stableMessageCount leaves the wire byte-identical", async () => {
    capturedCreateOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({ messages: thread });
      }).pipe(Effect.provide(makeLayer())),
    );
    expect(JSON.stringify(capturedCreateOpts!.messages)).toBe(JSON.stringify(wireOf(thread)));
  });

  it("complete(): n >= length leaves the wire byte-identical", async () => {
    capturedCreateOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({ messages: thread, stableMessageCount: thread.length });
      }).pipe(Effect.provide(makeLayer())),
    );
    expect(JSON.stringify(capturedCreateOpts!.messages)).toBe(JSON.stringify(wireOf(thread)));
  });

  it("complete(): the 1h TTL setting rides the explicit breakpoint too", async () => {
    capturedCreateOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({ messages: thread, stableMessageCount: 1 });
      }).pipe(Effect.provide(makeLayer({ anthropicCacheTtl: "1h" }))),
    );
    const sent = capturedCreateOpts!.messages as Wire;
    expect(blocksOf(sent[0]!)).toEqual([
      { type: "text", text: "task", cache_control: { type: "ephemeral", ttl: "1h" } },
    ]);
  });

  it("stream(): explicit breakpoint on messages[n-1] plus the top-level one", async () => {
    capturedStreamOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({ messages: thread, stableMessageCount: 3 });
        return yield* Stream.runDrain(stream);
      }).pipe(Effect.provide(makeLayer())),
    );
    const sent = capturedStreamOpts!.messages as Wire;
    expect(capturedStreamOpts!.cache_control).toEqual(CC);
    expect(blocksOf(sent[2]!)![0]).toMatchObject({ type: "tool_result", cache_control: CC });
  });

  it("stream(): absent stableMessageCount leaves the wire byte-identical", async () => {
    capturedStreamOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({ messages: thread });
        return yield* Stream.runDrain(stream);
      }).pipe(Effect.provide(makeLayer())),
    );
    expect(JSON.stringify(capturedStreamOpts!.messages)).toBe(JSON.stringify(wireOf(thread)));
  });

  it("completeStructured(): breakpoint on the stable prefix, appended instruction stays plain", async () => {
    capturedCreateOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.completeStructured({
          messages: [{ role: "user", content: "task" }],
          outputSchema: Schema.Struct({ a: Schema.Number }),
          stableMessageCount: 1,
        });
      }).pipe(Effect.provide(makeLayer())),
    );
    const sent = capturedCreateOpts!.messages as Wire;
    expect(capturedCreateOpts!.cache_control).toEqual(CC);
    expect(blocksOf(sent[0]!)).toEqual([{ type: "text", text: "task", cache_control: CC }]);
    expect(typeof sent[1]!.content).toBe("string");
  });
});

describe("Anthropic cacheSystemPrompt (opt-in system breakpoint, GH #371)", () => {
  const sysOf = (opts: Record<string, unknown> | null) => opts!.system;
  const complete = (extra: Record<string, unknown>, req: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({ messages: thread, ...req });
      }).pipe(Effect.provide(makeLayer(extra))),
    );

  it("knob unset: system stays a plain string", async () => {
    capturedCreateOpts = null;
    await complete({}, { systemPrompt: "be brief" });
    expect(sysOf(capturedCreateOpts)).toBe("be brief");
  });

  it("knob on: system becomes one text block with cache_control (complete)", async () => {
    capturedCreateOpts = null;
    await complete({ cacheSystemPrompt: true }, { systemPrompt: "be brief" });
    expect(sysOf(capturedCreateOpts)).toEqual([{ type: "text", text: "be brief", cache_control: CC }]);
  });

  it("knob on: 1h TTL rides the system marker", async () => {
    capturedCreateOpts = null;
    await complete({ cacheSystemPrompt: true, anthropicCacheTtl: "1h" }, { systemPrompt: "be brief" });
    expect(sysOf(capturedCreateOpts)).toEqual([
      { type: "text", text: "be brief", cache_control: { type: "ephemeral", ttl: "1h" } },
    ]);
  });

  it("knob on, no system prompt: no system content added, no crash", async () => {
    capturedCreateOpts = null;
    await complete({ cacheSystemPrompt: true }, {});
    expect(sysOf(capturedCreateOpts)).toBeUndefined();
  });

  it("knob on, empty system prompt: not marked", async () => {
    capturedCreateOpts = null;
    await complete({ cacheSystemPrompt: true }, { systemPrompt: "" });
    expect(sysOf(capturedCreateOpts)).toBe("");
  });

  it("knob on with stable hint: top-level + stable + system = 3 markers (<= 4)", async () => {
    capturedCreateOpts = null;
    await complete({ cacheSystemPrompt: true }, { systemPrompt: "be brief", stableMessageCount: 3 });
    const count = (v: unknown): number =>
      Array.isArray(v)
        ? v.reduce<number>((n, x) => n + count(x), 0)
        : v !== null && typeof v === "object"
          ? Object.entries(v).reduce((n, [k, x]) => n + (k === "cache_control" ? 1 : count(x)), 0)
          : 0;
    expect(count({ cache_control: capturedCreateOpts!.cache_control, s: sysOf(capturedCreateOpts), m: capturedCreateOpts!.messages })).toBe(3);
  });

  it("stream(): knob on marks system, knob off leaves a string", async () => {
    for (const [extra, expected] of [
      [{ cacheSystemPrompt: true }, [{ type: "text", text: "be brief", cache_control: CC }]],
      [{}, "be brief"],
    ] as const) {
      capturedStreamOpts = null;
      await Effect.runPromise(
        Effect.gen(function* () {
          const llm = yield* LLMService;
          const stream = yield* llm.stream({ messages: thread, systemPrompt: "be brief" });
          return yield* Stream.runDrain(stream);
        }).pipe(Effect.provide(makeLayer(extra))),
      );
      expect(sysOf(capturedStreamOpts)).toEqual(expected);
    }
  });

  it("completeStructured(): knob on marks system", async () => {
    capturedCreateOpts = null;
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.completeStructured({
          messages: [{ role: "user", content: "task" }],
          outputSchema: Schema.Struct({ a: Schema.Number }),
          systemPrompt: "be brief",
        });
      }).pipe(Effect.provide(makeLayer({ cacheSystemPrompt: true }))),
    );
    expect(sysOf(capturedCreateOpts)).toEqual([{ type: "text", text: "be brief", cache_control: CC }]);
  });

  it("applySystemBreakpoint is the identity for off / absent / empty", async () => {
    const { applySystemBreakpoint } = await import("../src/providers/anthropic-messages.js");
    expect(applySystemBreakpoint("s", undefined, CC)).toBe("s");
    expect(applySystemBreakpoint("s", false, CC)).toBe("s");
    expect(applySystemBreakpoint(undefined, true, CC)).toBeUndefined();
    expect(applySystemBreakpoint("", true, CC)).toBe("");
  });

  it("pre-existing cache_control on the stable target block is kept, not duplicated", () => {
    const own: readonly LLMMessage[] = [
      { role: "user", content: [{ type: "text", text: "static", cache_control: { type: "ephemeral", ttl: "1h" } }] },
      { role: "user", content: "tail" },
    ];
    const out = applyStableBreakpoint(own, wireOf(own), 1, CC);
    expect(blocksOf(out[0]!)).toEqual([
      { type: "text", text: "static", cache_control: { type: "ephemeral", ttl: "1h" } },
    ]);
  });

  it("fractional / negative / NaN stableMessageCount is safe", () => {
    const wire = wireOf(thread);
    for (const n of [-0.5, Number.NaN, Number.NEGATIVE_INFINITY, 0.5]) {
      expect(applyStableBreakpoint(thread, wire, n, CC)).toBe(wire);
    }
    expect(blocksOf(applyStableBreakpoint(thread, wire, 1.9, CC)[0]!)).toEqual([
      { type: "text", text: "task", cache_control: CC },
    ]);
  });
});

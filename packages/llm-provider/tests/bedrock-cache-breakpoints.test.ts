// Run: bun run repo test packages/llm-provider/tests/bedrock-cache-breakpoints.test.ts
//
// GH #371: Bedrock gets the explicit stable-prefix breakpoint (`stableMessageCount`,
// default on, hint-gated) and an opt-in system breakpoint (`cacheSystemPrompt`).
// Zero-token request-shape tests over a stubbed `fetch`.
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Effect, Layer, Schema, Stream } from "effect";
import { LLMConfig } from "../src/llm-config.js";
import { LLMService } from "../src/llm-service.js";
import { BedrockProviderLive } from "../src/providers/bedrock.js";
import { buildBedrockBody } from "../src/providers/bedrock-wire.js";
import { encodeEventStreamFrame } from "../src/providers/bedrock-eventstream.js";
import { priceFor } from "../src/price-book/price-book.js";
import type { LLMMessage, StreamEvent } from "../src/types.js";
import { fetchStub } from "./helpers/fetch-stub.js";

const MODEL = "us.anthropic.claude-sonnet-4-6";
const CC = { type: "ephemeral" } as const;
const originalFetch = globalThis.fetch;

let bodies: Array<Record<string, unknown>> = [];
let respond: () => Response = () => new Response("{}");
const ENV_KEYS = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_PROFILE",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_CONFIG_FILE",
  "AWS_EC2_METADATA_DISABLED",
] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.AWS_ACCESS_KEY_ID = "AKIDEXAMPLE";
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  process.env.AWS_REGION = "us-east-1";
  process.env.AWS_SHARED_CREDENTIALS_FILE = "/nonexistent/credentials";
  process.env.AWS_CONFIG_FILE = "/nonexistent/config";
  process.env.AWS_EC2_METADATA_DISABLED = "true";
  bodies = [];
  globalThis.fetch = fetchStub(async (_input, init) => {
    bodies.push(typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {});
    return respond();
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const config = (overrides: Partial<typeof LLMConfig.Service> = {}) =>
  LLMConfig.of({
    defaultProvider: "bedrock",
    defaultModel: MODEL,
    embeddingConfig: { model: "text-embedding-3-small", dimensions: 3, provider: "openai" as const, batchSize: 100 },
    supportsPromptCaching: true,
    maxRetries: 0,
    timeoutMs: 30_000,
    defaultMaxTokens: 1024,
    defaultTemperature: 0.7,
    ...overrides,
  });

const run = <A, E>(eff: Effect.Effect<A, E, LLMService>, overrides?: Partial<typeof LLMConfig.Service>) =>
  Effect.runPromise(
    eff.pipe(Effect.provide(BedrockProviderLive.pipe(Layer.provide(Layer.succeed(LLMConfig, config(overrides)))))),
  );

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const okMessage = (content: unknown[] = [{ type: "text", text: "ok" }], stop = "end_turn") => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: MODEL,
  content,
  stop_reason: stop,
  usage: { input_tokens: 10, output_tokens: 5 },
});

const thread: readonly LLMMessage[] = [
  { role: "user", content: "task" },
  { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "web-search", input: { q: "x" } }] },
  { role: "tool", toolCallId: "t1", toolName: "web-search", content: "result text" },
  { role: "user", content: "volatile tail" },
];

type WireMsg = { role: string; content: string | Array<Record<string, unknown>> };
const sentMessages = (): WireMsg[] => bodies[0]!.messages as WireMsg[];
const blocks = (m: WireMsg): Array<Record<string, unknown>> => (typeof m.content === "string" ? [] : m.content);
/** Count every `cache_control` marker in the body (top-level, system, messages). */
const countMarkers = (v: unknown): number =>
  Array.isArray(v)
    ? v.reduce<number>((n, x) => n + countMarkers(x), 0)
    : v !== null && typeof v === "object"
      ? Object.entries(v).reduce((n, [k, x]) => n + (k === "cache_control" ? 1 : countMarkers(x)), 0)
      : 0;

describe("Bedrock stableMessageCount (default on, hint-gated)", () => {
  it("complete(): explicit breakpoint on messages[n-1], tail untouched, top-level kept", async () => {
    respond = () => json(okMessage());
    await run(Effect.flatMap(LLMService, (llm) => llm.complete({ messages: thread, stableMessageCount: 3 })));
    expect(bodies[0]!.cache_control).toEqual(CC);
    expect(blocks(sentMessages()[2]!)[0]).toMatchObject({ type: "tool_result", cache_control: CC });
    expect(sentMessages()[3]).toEqual({ role: "user", content: "volatile tail" });
  });

  it("stream(): explicit breakpoint on messages[n-1]", async () => {
    const frame = encodeEventStreamFrame(
      { ":event-type": "chunk", ":content-type": "application/json", ":message-type": "event" },
      new TextEncoder().encode(
        JSON.stringify({ bytes: Buffer.from(JSON.stringify({ type: "message_stop" })).toString("base64") }),
      ),
    );
    respond = () => new Response(frame);
    await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({ messages: thread, stableMessageCount: 3 });
        yield* Stream.runDrain(stream);
      }),
    );
    expect(blocks(sentMessages()[2]!)[0]).toMatchObject({ type: "tool_result", cache_control: CC });
    expect(sentMessages()[3]).toEqual({ role: "user", content: "volatile tail" });
  });

  it("completeStructured(): breakpoint on the stable prefix, appended instruction stays plain", async () => {
    respond = () =>
      json(okMessage([{ type: "tool_use", id: "t1", name: "structured_output", input: { a: 1 } }], "tool_use"));
    await run(
      Effect.flatMap(LLMService, (llm) =>
        llm.completeStructured({
          messages: [{ role: "user", content: "task" }],
          outputSchema: Schema.Struct({ a: Schema.Number }),
          stableMessageCount: 1,
        }),
      ),
    );
    expect(blocks(sentMessages()[0]!)).toEqual([{ type: "text", text: "task", cache_control: CC }]);
    expect(typeof sentMessages()[1]!.content).toBe("string");
  });

  it("absent, 0, >= length, NaN, negative, fractional-below-1 leave messages byte-identical", () => {
    const base = JSON.stringify(buildBedrockBody({ model: MODEL, messages: thread, config: config() }).body.messages);
    for (const n of [undefined, 0, thread.length, thread.length + 3, Number.NaN, -2, 0.5]) {
      const built = buildBedrockBody({ model: MODEL, messages: thread, stableMessageCount: n, config: config() });
      expect(JSON.stringify(built.body.messages)).toBe(base);
    }
  });

  it("fractional count floors to the whole message below it", () => {
    const built = buildBedrockBody({ model: MODEL, messages: thread, stableMessageCount: 1.9, config: config() });
    expect(blocks((built.body.messages as WireMsg[])[0]!)).toEqual([{ type: "text", text: "task", cache_control: CC }]);
  });

  it("a cache_control the caller already set on the target block is kept, not duplicated", () => {
    const own: readonly LLMMessage[] = [
      { role: "user", content: [{ type: "text", text: "static", cache_control: { type: "ephemeral" } }] },
      { role: "user", content: "tail" },
    ];
    const built = buildBedrockBody({ model: MODEL, messages: own, stableMessageCount: 1, config: config() });
    expect(blocks((built.body.messages as WireMsg[])[0]!)).toEqual([
      { type: "text", text: "static", cache_control: CC },
    ]);
    expect(countMarkers(built.body)).toBe(2);
  });
});

describe("cacheSystemPrompt on Bedrock", () => {
  const sys = (over: Partial<typeof LLMConfig.Service>, systemPrompt: string | undefined, n?: number) =>
    buildBedrockBody({
      model: MODEL,
      messages: thread,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      stableMessageCount: n,
      config: config(over),
    }).body;

  it("knob off: system stays a plain string", () => {
    expect(sys({}, "be brief").system).toBe("be brief");
    expect(sys({ cacheSystemPrompt: false }, "be brief").system).toBe("be brief");
  });

  it("knob on: system becomes one text block carrying cache_control", () => {
    expect(sys({ cacheSystemPrompt: true }, "be brief").system).toEqual([
      { type: "text", text: "be brief", cache_control: CC },
    ]);
  });

  it("knob on, no system prompt: no system key, no crash", () => {
    expect(sys({ cacheSystemPrompt: true }, undefined)).not.toHaveProperty("system");
  });

  it("knob on, empty system prompt: not marked", () => {
    expect(sys({ cacheSystemPrompt: true }, "").system).toBe("");
  });

  it("top-level + stable + system never exceed 3 markers (limit is 4)", () => {
    expect(countMarkers(sys({ cacheSystemPrompt: true }, "be brief", 3))).toBe(3);
  });
});

describe("Bedrock opt-in cacheTtl ('1h')", () => {
  const CC_1H = { type: "ephemeral", ttl: "1h" } as const;
  const streamFrame = (e: unknown): Uint8Array =>
    encodeEventStreamFrame(
      { ":event-type": "chunk", ":content-type": "application/json", ":message-type": "event" },
      new TextEncoder().encode(JSON.stringify({ bytes: Buffer.from(JSON.stringify(e)).toString("base64") })),
    );
  const streamOf = (frames: Uint8Array[]): Response => {
    const all = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
    let off = 0;
    for (const f of frames) {
      all.set(f, off);
      off += f.length;
    }
    return new Response(all);
  };

  it("anthropicCacheTtl: '1h' adds ttl: '1h' to top-level, system, and stable breakpoints on complete(), stream(), and completeStructured()", async () => {
    respond = () => json(okMessage());
    await run(
      Effect.flatMap(LLMService, (llm) =>
        llm.complete({ messages: thread, systemPrompt: "be brief", stableMessageCount: 3 }),
      ),
      { anthropicCacheTtl: "1h", cacheSystemPrompt: true },
    );
    expect(bodies[0]!.cache_control).toEqual(CC_1H);
    expect(bodies[0]!.system).toEqual([{ type: "text", text: "be brief", cache_control: CC_1H }]);
    expect(blocks(sentMessages()[2]!)[0]).toMatchObject({ type: "tool_result", cache_control: CC_1H });
    expect(countMarkers(bodies[0]!)).toBe(3);

    bodies = [];
    respond = () => streamOf([streamFrame({ type: "message_stop" })]);
    await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({ messages: thread, systemPrompt: "be brief", stableMessageCount: 3 });
        yield* Stream.runDrain(stream);
      }),
      { anthropicCacheTtl: "1h", cacheSystemPrompt: true },
    );
    expect(bodies[0]!.cache_control).toEqual(CC_1H);
    expect(bodies[0]!.system).toEqual([{ type: "text", text: "be brief", cache_control: CC_1H }]);
    expect(blocks(sentMessages()[2]!)[0]).toMatchObject({ type: "tool_result", cache_control: CC_1H });
    expect(countMarkers(bodies[0]!)).toBe(3);

    bodies = [];
    respond = () =>
      json(okMessage([{ type: "tool_use", id: "t1", name: "structured_output", input: { a: 1 } }], "tool_use"));
    await run(
      Effect.flatMap(LLMService, (llm) =>
        llm.completeStructured({
          messages: [{ role: "user", content: "task" }],
          systemPrompt: "be brief",
          outputSchema: Schema.Struct({ a: Schema.Number }),
          stableMessageCount: 1,
        }),
      ),
      { anthropicCacheTtl: "1h", cacheSystemPrompt: true },
    );
    expect(bodies[0]!.cache_control).toEqual(CC_1H);
    expect(bodies[0]!.system).toEqual([{ type: "text", text: "be brief", cache_control: CC_1H }]);
    expect(blocks(sentMessages()[0]!)).toEqual([{ type: "text", text: "task", cache_control: CC_1H }]);
    expect(countMarkers(bodies[0]!)).toBe(3);
  });

  it("unset and '5m' keep cache_control byte-identical (no ttl key)", async () => {
    for (const ttl of [undefined, "5m"] as const) {
      bodies = [];
      respond = () => json(okMessage());
      await run(
        Effect.flatMap(LLMService, (llm) =>
          llm.complete({ messages: thread, systemPrompt: "be brief", stableMessageCount: 3 }),
        ),
        { ...(ttl !== undefined ? { anthropicCacheTtl: ttl } : {}), cacheSystemPrompt: true },
      );
      expect(JSON.stringify(bodies[0]!.cache_control)).toBe('{"type":"ephemeral"}');
      expect(JSON.stringify(bodies[0]!.system)).toBe('[{"type":"text","text":"be brief","cache_control":{"type":"ephemeral"}}]');
      expect(JSON.stringify(blocks(sentMessages()[2]!)[0]!.cache_control)).toBe('{"type":"ephemeral"}');
    }
  });

  it("request.model.cacheTtl overrides config.anthropicCacheTtl in both directions", async () => {
    respond = () => json(okMessage());
    await run(
      Effect.flatMap(LLMService, (llm) =>
        llm.complete({
          messages: thread,
          stableMessageCount: 3,
          model: { provider: "bedrock", model: MODEL, cacheTtl: "1h" },
        }),
      ),
      { anthropicCacheTtl: "5m" },
    );
    expect(bodies[0]!.cache_control).toEqual(CC_1H);
    expect(blocks(sentMessages()[2]!)[0]).toMatchObject({ type: "tool_result", cache_control: CC_1H });

    bodies = [];
    await run(
      Effect.flatMap(LLMService, (llm) =>
        llm.complete({
          messages: thread,
          stableMessageCount: 3,
          model: { provider: "bedrock", model: MODEL, cacheTtl: "5m" },
        }),
      ),
      { anthropicCacheTtl: "1h" },
    );
    expect(JSON.stringify(bodies[0]!.cache_control)).toBe('{"type":"ephemeral"}');
    expect(JSON.stringify(blocks(sentMessages()[2]!)[0]!.cache_control)).toBe('{"type":"ephemeral"}');
  });

  it("attributes cacheCreation1hInputTokens and bills 1h writes at Bedrock cacheWrite1h on complete() and stream()", async () => {
    const price = priceFor("bedrock", MODEL);
    expect(price._tag).toBe("Some");
    const expectedCost =
      price._tag === "Some"
        ? (10 * price.value.input +
            500 * (price.value.cacheRead ?? 0) +
            100 * (price.value.cacheWrite1h ?? 0) +
            5 * price.value.output) /
          1_000_000
        : 0;

    respond = () =>
      json({
        ...okMessage(),
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 100,
          cache_read_input_tokens: 500,
        },
      });
    const res = await run(
      Effect.flatMap(LLMService, (llm) => llm.complete({ messages: [{ role: "user", content: "hi" }] })),
      { anthropicCacheTtl: "1h" },
    );
    expect(res.usage.cacheCreationInputTokens).toBe(100);
    expect(res.usage.cacheCreation5mInputTokens).toBe(0);
    expect(res.usage.cacheCreation1hInputTokens).toBe(100);
    expect(res.usage.estimatedCost).toBeCloseTo(expectedCost, 10);

    respond = () =>
      streamOf([
        streamFrame({
          type: "message_start",
          message: {
            model: MODEL,
            usage: {
              input_tokens: 10,
              output_tokens: 0,
              cache_creation_input_tokens: 100,
              cache_read_input_tokens: 500,
            },
          },
        }),
        streamFrame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }),
        streamFrame({ type: "message_stop" }),
      ]);
    const events = await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({ messages: [{ role: "user", content: "hi" }] });
        return Array.from(yield* Stream.runCollect(stream)) as StreamEvent[];
      }),
      { anthropicCacheTtl: "1h" },
    );
    const usageEvent = events.find((e) => e.type === "usage");
    expect(usageEvent?.type).toBe("usage");
    if (usageEvent?.type === "usage") {
      expect(usageEvent.usage.cacheCreationInputTokens).toBe(100);
      expect(usageEvent.usage.cacheCreation5mInputTokens).toBe(0);
      expect(usageEvent.usage.cacheCreation1hInputTokens).toBe(100);
      expect(usageEvent.usage.estimatedCost).toBeCloseTo(expectedCost, 10);
    }
  });

  it("Bedrock isolation: never emits defer_loading even when tools set deferLoading: true alongside cache breakpoints", async () => {
    respond = () => json(okMessage());
    await run(
      Effect.flatMap(LLMService, (llm) =>
        llm.complete({
          messages: thread,
          systemPrompt: "sys",
          stableMessageCount: 3,
          tools: [
            { name: "plain", description: "p", inputSchema: { type: "object", properties: {} } },
            { name: "deferred", description: "d", inputSchema: { type: "object", properties: {} }, deferLoading: true },
          ],
        }),
      ),
      { cacheSystemPrompt: true },
    );
    const body = bodies[0]!;
    expect(JSON.stringify(body.tools)).not.toContain("defer_loading");
    expect(body.system).toEqual([{ type: "text", text: "sys", cache_control: CC }]);
    expect(blocks(sentMessages()[2]!)[0]).toMatchObject({ type: "tool_result", cache_control: CC });
    expect(body.cache_control).toEqual(CC);
  });
});

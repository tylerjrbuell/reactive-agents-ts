// Run: bun run repo test packages/llm-provider/tests/bedrock-provider.test.ts
//
// Bedrock adapter over a stubbed `fetch`: request shape (URL, SigV4 headers,
// body), tool-use round trip, tools on BOTH complete() and stream(),
// cache_control, usage + price mapping, eventstream streaming, error mapping.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Effect, Layer, Schema, Stream } from "effect";
import { LLMConfig } from "../src/llm-config.js";
import { LLMService } from "../src/llm-service.js";
import { BedrockProviderLive } from "../src/providers/bedrock.js";
import { bedrockException } from "../src/providers/bedrock-transport.js";
import { encodeEventStreamFrame } from "../src/providers/bedrock-eventstream.js";
import { bedrockAnthropicModelId, bedrockCapability } from "../src/providers/bedrock-wire.js";
import { priceFor } from "../src/price-book/price-book.js";
import type { StreamEvent } from "../src/types.js";
import { fetchStub } from "./helpers/fetch-stub.js";

const MODEL = "us.anthropic.claude-sonnet-4-6";
const originalFetch = globalThis.fetch;

type Seen = { url: string; headers: Record<string, string>; body: Record<string, unknown> };
let seen: Seen[] = [];
let respond: (call: Seen) => Response = () => new Response("{}", { status: 200 });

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
  // Hermetic: never read the developer's real ~/.aws or reach the metadata service.
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.AWS_ACCESS_KEY_ID = "AKIDEXAMPLE";
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  process.env.AWS_REGION = "us-east-1";
  process.env.AWS_SHARED_CREDENTIALS_FILE = "/nonexistent/credentials";
  process.env.AWS_CONFIG_FILE = "/nonexistent/config";
  process.env.AWS_EC2_METADATA_DISABLED = "true";
  seen = [];
  respond = () => new Response("{}", { status: 200 });
  globalThis.fetch = fetchStub(async (input, init) => {
    const call: Seen = {
      url: String(input),
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    };
    seen.push(call);
    return respond(call);
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const layer = (overrides: Partial<typeof LLMConfig.Service> = {}) =>
  BedrockProviderLive.pipe(
    Layer.provide(
      Layer.succeed(
        LLMConfig,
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
        }),
      ),
    ),
  );

const run = <A, E>(eff: Effect.Effect<A, E, LLMService>, overrides?: Partial<typeof LLMConfig.Service>) =>
  Effect.runPromise(eff.pipe(Effect.provide(layer(overrides))));

/** The typed failure of an effect (not the FiberFailure wrapper `runPromise` rejects with). */
const failureOf = (eff: Effect.Effect<unknown, unknown, LLMService>, overrides?: Partial<typeof LLMConfig.Service>) =>
  Effect.runPromise(Effect.flip(eff).pipe(Effect.provide(layer(overrides)))) as Promise<{
    _tag: string;
    message: string;
  }>;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const messageBody = (content: unknown[], usage: Record<string, number> = { input_tokens: 10, output_tokens: 5 }, stop = "end_turn") => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: MODEL,
  content,
  stop_reason: stop,
  usage,
});

const tool = {
  name: "get_weather",
  description: "Weather",
  inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
};

describe("bedrock request shape", () => {
  it("POSTs a SigV4-signed InvokeModel body to the region host, model in the path", async () => {
    respond = () => json(messageBody([{ type: "text", text: "hi" }]));
    const res = await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({ messages: [{ role: "user", content: "hello" }], systemPrompt: "be brief" });
      }),
    );
    expect(res.content).toBe("hi");
    const call = seen[0]!;
    expect(call.url).toBe(`https://bedrock-runtime.us-east-1.amazonaws.com/model/${MODEL}/invoke`);
    expect(call.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=accept;content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(call.headers["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/);
    expect(call.body.anthropic_version).toBe("bedrock-2023-05-31");
    expect(call.body).not.toHaveProperty("model");
    expect(call.body).not.toHaveProperty("stream");
    expect(call.body.system).toBe("be brief");
    expect(call.body.messages).toEqual([{ role: "user", content: "hello" }]);
    expect(typeof call.body.max_tokens).toBe("number");
  });

  it("percent-encodes a ':' model id in the URL path", async () => {
    respond = () => json(messageBody([{ type: "text", text: "ok" }]));
    await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "x" }],
          model: { provider: "bedrock", model: "anthropic.claude-3-5-haiku-20241022-v1:0" },
        });
      }),
    );
    expect(seen[0]!.url).toContain("/model/anthropic.claude-3-5-haiku-20241022-v1%3A0/invoke");
  });

  it("signs the session token for temporary credentials", async () => {
    process.env.AWS_SESSION_TOKEN = "SESSION";
    respond = () => json(messageBody([{ type: "text", text: "ok" }]));
    await run(Effect.flatMap(LLMService, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] })));
    expect(seen[0]!.headers["x-amz-security-token"]).toBe("SESSION");
    expect(seen[0]!.headers.authorization).toContain("x-amz-security-token");
  });

  it("uses a Bedrock API key as a bearer token instead of SigV4", async () => {
    process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-api-key";
    delete process.env.AWS_ACCESS_KEY_ID;
    respond = () => json(messageBody([{ type: "text", text: "ok" }]));
    await run(Effect.flatMap(LLMService, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] })));
    expect(seen[0]!.headers.authorization).toBe("Bearer bedrock-api-key");
    expect(seen[0]!.headers).not.toHaveProperty("x-amz-date");
  });

  it("honours providerConfig.baseUrl (VPC endpoint / proxy)", async () => {
    respond = () => json(messageBody([{ type: "text", text: "ok" }]));
    await run(Effect.flatMap(LLMService, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] })), {
      providerConfig: { baseUrl: "https://vpce.example.internal/" },
    });
    expect(seen[0]!.url.startsWith("https://vpce.example.internal/model/")).toBe(true);
  });

  it("sends automatic prompt caching (top-level cache_control)", async () => {
    respond = () => json(messageBody([{ type: "text", text: "ok" }]));
    await run(Effect.flatMap(LLMService, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] })));
    expect(seen[0]!.body.cache_control).toEqual({ type: "ephemeral" });
  });

  it("keeps per-block cache_control the caller set (makeCacheable content)", async () => {
    respond = () => json(messageBody([{ type: "text", text: "ok" }]));
    await run(
      Effect.flatMap(LLMService, (llm) =>
        llm.complete({
          messages: [
            { role: "user", content: [{ type: "text", text: "static", cache_control: { type: "ephemeral" } }, { type: "text", text: "dynamic" }] },
          ],
        }),
      ),
    );
    const content = (seen[0]!.body.messages as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content;
    expect(content[0]).toMatchObject({ text: "static", cache_control: { type: "ephemeral" } });
    expect(content[1]).not.toHaveProperty("cache_control");
  });
});

describe("bedrock tool use", () => {
  it("round-trips a tool call: tool_use -> toolCalls -> tool_result on the next request", async () => {
    respond = () =>
      json(
        messageBody([{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Oslo" } }], { input_tokens: 20, output_tokens: 8 }, "tool_use"),
      );
    const first = await run(
      Effect.flatMap(LLMService, (llm) => llm.complete({ messages: [{ role: "user", content: "weather in Oslo?" }], tools: [tool] })),
    );
    expect(first.stopReason).toBe("tool_use");
    expect(first.toolCalls).toEqual([{ id: "toolu_1", name: "get_weather", input: { city: "Oslo" } }]);

    respond = () => json(messageBody([{ type: "text", text: "Sunny" }]));
    const second = await run(
      Effect.flatMap(LLMService, (llm) =>
        llm.complete({
          messages: [
            { role: "user", content: "weather in Oslo?" },
            { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Oslo" } }] },
            { role: "tool", toolCallId: "toolu_1", toolName: "get_weather", content: "sunny, 21C" },
          ],
          tools: [tool],
        }),
      ),
    );
    expect(second.content).toBe("Sunny");
    const msgs = seen[1]!.body.messages as Array<{ role: string; content: unknown }>;
    expect(msgs[2]).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "sunny, 21C" }],
    });
  });

  it("passes tools to BOTH complete() and stream()", async () => {
    respond = (call) =>
      call.url.endsWith("/invoke")
        ? json(messageBody([{ type: "text", text: "ok" }]))
        : new Response(streamBytes([event({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } }), event({ type: "message_stop" })]));
    await run(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* llm.complete({ messages: [{ role: "user", content: "x" }], tools: [tool] });
        const stream = yield* llm.stream({ messages: [{ role: "user", content: "x" }], tools: [tool] });
        yield* Stream.runCollect(stream);
      }),
    );
    expect(seen).toHaveLength(2);
    for (const call of seen) {
      const tools = call.body.tools as Array<{ name: string; input_schema: { type: string } }>;
      expect(tools.map((t) => t.name)).toEqual(["get_weather"]);
      expect(tools[0]!.input_schema.type).toBe("object");
    }
    expect(seen[1]!.url.endsWith("/invoke-with-response-stream")).toBe(true);
    expect(seen[1]!.body).not.toHaveProperty("stream");
  });
});

describe("bedrock usage and price mapping", () => {
  it("counts cache pools in inputTokens and prices them at the Bedrock model's own rate", async () => {
    respond = () =>
      json(
        messageBody([{ type: "text", text: "ok" }], {
          input_tokens: 100,
          cache_read_input_tokens: 1000,
          cache_creation_input_tokens: 200,
          output_tokens: 50,
        }),
      );
    const res = await run(Effect.flatMap(LLMService, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] })));
    expect(res.usage.inputTokens).toBe(1300);
    expect(res.usage.outputTokens).toBe(50);
    expect(res.usage.cacheReadInputTokens).toBe(1000);
    expect(res.usage.cacheCreationInputTokens).toBe(200);
    const price = priceFor("bedrock", MODEL);
    expect(price._tag).toBe("Some");
    if (price._tag === "Some") {
      const p = price.value;
      const expected =
        (100 * p.input + 1000 * (p.cacheRead ?? 0) + 200 * (p.cacheWrite5m ?? 0) + 50 * p.output) / 1_000_000;
      expect(res.usage.estimatedCost).toBeCloseTo(expected, 10);
      expect(res.usage.priceSource).toBe("price-book");
    }
  });

  it("reports an unknown price (no cost) for an unpriced Bedrock id, never zero", async () => {
    respond = () => json(messageBody([{ type: "text", text: "ok" }]));
    const res = await run(
      Effect.flatMap(LLMService, (llm) =>
        llm.complete({ messages: [{ role: "user", content: "x" }], model: { provider: "bedrock", model: "us.anthropic.claude-unpriced-9-v1:0" } }),
      ),
    );
    expect(res.usage.estimatedCost).toBeUndefined();
    expect(res.usage.priceSource).toBe("unknown");
  });
});

// ─── eventstream helpers ───

const enc = new TextEncoder();
const event = (e: unknown): Uint8Array =>
  encodeEventStreamFrame(
    { ":event-type": "chunk", ":content-type": "application/json", ":message-type": "event" },
    enc.encode(JSON.stringify({ bytes: Buffer.from(JSON.stringify(e)).toString("base64") })),
  );
const streamBytes = (frames: Uint8Array[], chunkSize = 0): ReadableStream<Uint8Array> => {
  const all = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
  let off = 0;
  for (const f of frames) {
    all.set(f, off);
    off += f.length;
  }
  return new ReadableStream({
    start(c) {
      if (chunkSize <= 0) c.enqueue(all);
      else for (let i = 0; i < all.length; i += chunkSize) c.enqueue(all.subarray(i, i + chunkSize));
      c.close();
    },
  });
};

const collectEffect = (req: Parameters<LLMService["Type"]["stream"]>[0]) =>
  Effect.gen(function* () {
    const llm = yield* LLMService;
    const stream = yield* llm.stream(req);
    return Array.from(yield* Stream.runCollect(stream)) as StreamEvent[];
  });
const collect = (req: Parameters<LLMService["Type"]["stream"]>[0], overrides?: Partial<typeof LLMConfig.Service>) =>
  run(collectEffect(req), overrides);

describe("bedrock streaming (binary eventstream)", () => {
  const frames = [
    event({ type: "message_start", message: { model: MODEL, usage: { input_tokens: 30, cache_read_input_tokens: 500, output_tokens: 1 } } }),
    event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }),
    event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }),
    event({ type: "content_block_stop", index: 0 }),
    event({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_9", name: "get_weather", input: {} } }),
    event({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"city\":" } }),
    event({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"Oslo\"}" } }),
    event({ type: "content_block_stop", index: 1 }),
    event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 42 } }),
    event({ type: "message_stop" }),
  ];

  it("emits text, tool_use start+delta, content_complete and priced usage in order", async () => {
    respond = () => new Response(streamBytes(frames));
    const events = await collect({ messages: [{ role: "user", content: "x" }], tools: [tool] });
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      "text_delta",
      "text_delta",
      "tool_use_start",
      "tool_use_delta",
      "tool_use_delta",
      "content_complete",
      "usage",
    ]);
    const start = events.find((e) => e.type === "tool_use_start");
    expect(start).toMatchObject({ id: "toolu_9", name: "get_weather" });
    const complete = events.find((e) => e.type === "content_complete");
    expect(complete).toMatchObject({ content: "Hello" });
    const usage = events.find((e) => e.type === "usage");
    expect(usage).toMatchObject({ usage: { inputTokens: 530, outputTokens: 42, cacheReadInputTokens: 500 } });
    expect(usage && usage.type === "usage" ? usage.usage.estimatedCost : undefined).toBeGreaterThan(0);
  });

  it("decodes the same stream delivered in tiny network chunks", async () => {
    respond = () => new Response(streamBytes(frames, 7));
    const events = await collect({ messages: [{ role: "user", content: "x" }] });
    expect(events.filter((e) => e.type === "text_delta")).toHaveLength(2);
    expect(events.at(-1)?.type).toBe("usage");
  });

  it("fails with a typed error on an exception frame", async () => {
    respond = () =>
      new Response(
        streamBytes([
          event({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } }),
          encodeEventStreamFrame(
            { ":message-type": "exception", ":exception-type": "validationException" },
            enc.encode(JSON.stringify({ message: "bad request body" })),
          ),
        ]),
      );
    const failure = await failureOf(collectEffect({ messages: [{ role: "user", content: "x" }] }));
    expect(failure._tag).toBe("LLMError");
    expect(failure.message).toContain("bad request body");
  });

  it("fails clearly when the stream ends before message_stop", async () => {
    respond = () => new Response(streamBytes(frames.slice(0, 3)));
    const failure = await failureOf(collectEffect({ messages: [{ role: "user", content: "x" }] }));
    expect(failure.message).toContain("before message_stop");
  });
});

describe("bedrock error mapping", () => {
  it("maps a 403 AccessDeniedException to a permanent LLMError carrying Bedrock's own message", async () => {
    respond = () =>
      new Response(JSON.stringify({ message: "You don't have access to the model with the specified model ID." }), {
        status: 403,
        headers: { "x-amzn-errortype": "AccessDeniedException:http://internal.amazon.com/coral/" },
      });
    const err = await failureOf(Effect.flatMap(LLMService, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] })));
    expect(err._tag).toBe("LLMError");
    expect(err.message).toContain("AccessDeniedException");
    expect(err.message).toContain("don't have access to the model");
    expect(err.message).not.toContain("API key");
  });

  it("maps a 400 ValidationException to a permanent LLMError (not retried)", async () => {
    respond = () => json({ message: "Invocation of model ID ... isn't supported. Use an inference profile." }, 400);
    const err = await failureOf(Effect.flatMap(LLMService, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] })));
    expect(err._tag).toBe("LLMError");
    expect(seen).toHaveLength(1);
  });

  it("maps throttling and server exceptions to the retryable rate-limit class", () => {
    const throttled = bedrockException("ThrottlingException", "Too many requests", 429, MODEL);
    expect(throttled._tag).toBe("LLMRateLimitError");
    const byName = bedrockException("throttlingException", "slow down", undefined, MODEL);
    expect(byName._tag).toBe("LLMRateLimitError");
    const down = bedrockException("ServiceUnavailableException", "busy", 503, MODEL);
    expect(down._tag).toBe("LLMRateLimitError");
  });

  it("fails with an actionable message when no region is set (no silent default)", async () => {
    delete process.env.AWS_REGION;
    const err = await failureOf(Effect.flatMap(LLMService, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] })));
    expect(err.message).toContain("AWS_REGION");
    expect(seen).toHaveLength(0);
  });

  it("fails with an actionable message when no credentials are found", async () => {
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    const err = await failureOf(Effect.flatMap(LLMService, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] })));
    expect(err.message).toContain("AWS_ACCESS_KEY_ID");
    expect(seen).toHaveLength(0);
  });

  it("rejects a non-Claude Bedrock model id before any request", async () => {
    const err = await failureOf(
      Effect.flatMap(LLMService, (llm) =>
        llm.complete({ messages: [{ role: "user", content: "x" }], model: { provider: "bedrock", model: "amazon.nova-pro-v1:0" } }),
      ),
    );
    expect(err.message).toContain("not an Anthropic Claude model id");
    expect(seen).toHaveLength(0);
  });

  it("fails an empty max_tokens stop instead of returning silent empty content", async () => {
    respond = () => json(messageBody([], { input_tokens: 5, output_tokens: 0 }, "max_tokens"));
    const err = await failureOf(Effect.flatMap(LLMService, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] })));
    expect(err.message).toContain("max_tokens");
    expect(err).toMatchObject({
      _tag: "LLMOutputBudgetExhaustedError",
      provider: "bedrock",
      stopReason: "max_tokens",
      outputTokens: 0,
    });
    const maxTokens = "maxTokens" in err ? err.maxTokens : undefined;
    expect(typeof maxTokens).toBe("number");
    expect(maxTokens as number).toBeGreaterThan(0);
  });
});

describe("bedrock structured output", () => {
  it("forces one tool whose input_schema is the target schema", async () => {
    respond = () =>
      json(messageBody([{ type: "tool_use", id: "t1", name: "structured_output", input: { city: "Oslo" } }], { input_tokens: 5, output_tokens: 5 }, "tool_use"));
    const out = await run(
      Effect.flatMap(LLMService, (llm) =>
        llm.completeStructured({
          messages: [{ role: "user", content: "extract" }],
          outputSchema: Schema.Struct({ city: Schema.String }),
        }),
      ),
    );
    expect(out).toEqual({ city: "Oslo" });
    const body = seen[0]!.body as { tools: Array<{ name: string }>; tool_choice: { type: string; name: string } };
    expect(body.tools.map((t) => t.name)).toEqual(["structured_output"]);
    expect(body.tool_choice).toMatchObject({ type: "tool", name: "structured_output" });
  });
});

describe("bedrock model id mapping", () => {
  it("maps Bedrock ids to the Anthropic id (region prefix, vendor prefix, version suffix, @date)", () => {
    expect(bedrockAnthropicModelId("us.anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe("claude-sonnet-4-5-20250929");
    expect(bedrockAnthropicModelId("eu.anthropic.claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
    expect(bedrockAnthropicModelId("global.anthropic.claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
    expect(bedrockAnthropicModelId("anthropic.claude-haiku-4-5@20251001")).toBe("claude-haiku-4-5-20251001");
    expect(bedrockAnthropicModelId("anthropic.claude-3-opus-20240229-v1:0")).toBe("claude-3-opus-20240229");
  });

  it("does not map ARNs or non-Claude ids", () => {
    expect(bedrockAnthropicModelId("arn:aws:bedrock:us-east-1:1:application-inference-profile/abc")).toBeUndefined();
    expect(bedrockAnthropicModelId("amazon.nova-pro-v1:0")).toBeUndefined();
  });

  it("resolves capability from the Anthropic row, and an ARN to the provisional hosted row", () => {
    const mapped = bedrockCapability("us.anthropic.claude-sonnet-4-6");
    expect(mapped.recommendedNumCtx).toBeGreaterThan(100_000);
    const arn = bedrockCapability("arn:aws:bedrock:us-east-1:1:application-inference-profile/abc");
    expect(arn.provisional).toBe(true);
    expect(arn.recommendedNumCtx).toBeGreaterThan(100_000);
  });
});

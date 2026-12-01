/**
 * Pin: interrupting an LLM call cancels the provider request.
 *
 * Terminate, stop and pause interrupt the fiber running `complete()`,
 * `stream()` or `completeStructured()`. Before this pin, Anthropic, OpenAI, Gemini and LiteLLM kept the
 * HTTP request running to the end after the fiber was gone, and the provider
 * billed every token. Each case starts a call against a fake transport that
 * never answers, interrupts the fiber once the request reaches the transport,
 * and asserts the transport sees the abort within 100ms.
 *
 * The three SDK providers use a fake SDK client (`mock.module`) that records
 * the `AbortSignal` it is handed; the SDKs themselves cancel their `fetch` on
 * that signal. LiteLLM talks `fetch` directly, so its case uses a real local
 * TCP server speaking HTTP and observes the socket close.
 */
import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { Effect, Fiber, Layer, Schema, Stream } from "effect";
import { makeLLMConfig, type LLMConfigValue } from "./helpers/llm-config.js";

// ─── Fake transport probe ───

/** What one fake request saw: when it started and when its signal fired. */
type Probe = {
  started: Promise<void>;
  markStarted: () => void;
  abortedAt: number | undefined;
};

let probe: Probe = newProbe();

function newProbe(): Probe {
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  return { started, markStarted, abortedAt: undefined };
}

/** Never resolves; rejects (and stamps the probe) when `signal` fires. */
function hangUntilAborted(signal: AbortSignal | undefined): Promise<never> {
  probe.markStarted();
  return new Promise<never>((_resolve, reject) => {
    signal?.addEventListener("abort", () => {
      probe.abortedAt = performance.now();
      reject(new DOMException("aborted", "AbortError"));
    });
  });
}

/** An async iterable whose first `next()` hangs until `signal` fires. */
function hangingIterable(signal: AbortSignal | undefined): AsyncIterable<never> {
  return {
    [Symbol.asyncIterator]: () => ({ next: () => hangUntilAborted(signal) }),
  };
}

type ReqOpts = { signal?: AbortSignal } | undefined;

// ─── SDK fakes (installed before the providers load the SDKs lazily) ───

/** Events the provider subscribed to on the fake Anthropic MessageStream. */
const anthropicStreamListeners: string[] = [];

const realAnthropic = { ...(await import("@anthropic-ai/sdk")) };
const realOpenAI = { ...(await import("openai")) };
const realGenAI = { ...(await import("@google/genai")) };
afterAll(() => {
  mock.module("@anthropic-ai/sdk", () => realAnthropic);
  mock.module("openai", () => realOpenAI);
  mock.module("@google/genai", () => realGenAI);
});

mock.module("@anthropic-ai/sdk", () => ({
  default: class FakeAnthropic {
    messages = {
      create: (_body: unknown, opts: ReqOpts) => hangUntilAborted(opts?.signal),
      stream: (_body: unknown, opts: ReqOpts) => {
        void hangUntilAborted(opts?.signal).catch(() => {});
        return {
          on: (event: string) => {
            anthropicStreamListeners.push(event);
          },
        };
      },
    };
  },
}));

mock.module("openai", () => ({
  default: class FakeOpenAI {
    chat = {
      completions: {
        create: (body: { stream?: boolean }, opts: ReqOpts) =>
          body.stream === true
            ? Promise.resolve(hangingIterable(opts?.signal))
            : hangUntilAborted(opts?.signal),
      },
    };
    embeddings = { create: () => Promise.resolve({ data: [] }) };
  },
}));

type GeminiCall = { config?: { abortSignal?: AbortSignal } };
mock.module("@google/genai", () => ({
  GoogleGenAI: class FakeGoogleGenAI {
    models = {
      generateContent: (opts: GeminiCall) => hangUntilAborted(opts.config?.abortSignal),
      generateContentStream: (opts: GeminiCall) =>
        Promise.resolve(hangingIterable(opts.config?.abortSignal)),
      embedContent: () => Promise.resolve({ embeddings: [] }),
    };
  },
}));

// ─── LiteLLM: a real local server that never answers ───

// Raw TCP, not `node:http`: Bun's `node:http` server does not report a
// client disconnect, while a `node:net` socket closes the moment `fetch`
// aborts.
let server: Server;
let baseUrl = "";
const sockets = new Set<Socket>();

beforeAll(async () => {
  server = createServer((socket) => {
    sockets.add(socket);
    let head = "";
    let answered = false;
    socket.on("data", (chunk) => {
      head += chunk.toString();
      if (answered || !head.includes("\r\n\r\n")) return;
      answered = true;
      probe.markStarted();
      // Send headers so `fetch` resolves, then never send a body: the JSON
      // read (complete) and the SSE read (stream) both hang.
      socket.write(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n",
      );
    });
    socket.on("close", () => {
      sockets.delete(socket);
      if (answered) probe.abortedAt ??= performance.now();
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  for (const socket of sockets) socket.destroy();
  server.close();
});

// ─── Provider layers ───

type Mod = typeof import("../src/index.js");
let mod: Mod;
beforeAll(async () => {
  mod = await import("../src/index.js");
});

type ProviderName = "anthropic" | "openai" | "gemini" | "litellm";

function layerFor(provider: ProviderName) {
  const base: Partial<LLMConfigValue> = { maxRetries: 0, timeoutMs: 30_000 };
  const cfg: Record<ProviderName, Partial<LLMConfigValue>> = {
    anthropic: { defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5", anthropicApiKey: "k" },
    openai: { defaultProvider: "openai", defaultModel: "gpt-4o-mini", openaiApiKey: "k" },
    gemini: { defaultProvider: "gemini", defaultModel: "gemini-2.5-flash", googleApiKey: "k" },
    litellm: {
      defaultProvider: "litellm",
      defaultModel: "openai/gpt-4o-mini",
      providerConfig: { baseUrl },
    },
  };
  const live = {
    anthropic: mod.AnthropicProviderLive,
    openai: mod.OpenAIProviderLive,
    gemini: mod.GeminiProviderLive,
    litellm: mod.LiteLLMProviderLive,
  }[provider];
  return Layer.provide(
    live,
    Layer.succeed(mod.LLMConfig, mod.LLMConfig.of(makeLLMConfig({ ...base, ...cfg[provider] }))),
  );
}

const request = { messages: [{ role: "user" as const, content: "hi" }] };

type Call = "complete" | "stream" | "completeStructured";

/**
 * Fork `call`, wait until the request reaches the fake transport, interrupt
 * the fiber, and return how long after the interrupt the transport saw the
 * abort (undefined when it never did).
 */
async function abortLatencyMs(
  provider: ProviderName,
  call: Call,
): Promise<number | undefined> {
  probe = newProbe();
  const program = Effect.gen(function* () {
    const llm = yield* mod.LLMService;
    if (call === "complete") {
      yield* llm.complete(request);
    } else if (call === "completeStructured") {
      yield* llm.completeStructured({ ...request, outputSchema: Schema.Struct({ ok: Schema.Boolean }) });
    } else {
      yield* Stream.runDrain(yield* llm.stream(request));
    }
  }).pipe(Effect.provide(layerFor(provider)));

  const fiber = Effect.runFork(program);
  await probe.started;
  const interruptedAt = performance.now();
  await Effect.runPromise(Fiber.interrupt(fiber));
  // Give an abort that is late (but present) a fair window to land.
  await new Promise((resolve) => setTimeout(resolve, 150));
  return probe.abortedAt === undefined ? undefined : probe.abortedAt - interruptedAt;
}

describe("interrupting an LLM call cancels the provider request", () => {
  const providers: readonly ProviderName[] = ["anthropic", "openai", "gemini", "litellm"];
  for (const provider of providers) {
    for (const call of ["complete", "stream", "completeStructured"] as const) {
      it(`${provider} ${call}() aborts the transport within 100ms`, async () => {
        const latency = await abortLatencyMs(provider, call);
        expect(latency).toBeDefined();
        expect(latency ?? Number.POSITIVE_INFINITY).toBeLessThan(100);
      });
    }
  }

  // The real Anthropic MessageStream turns an abort with no "abort" listener
  // into an unhandled rejection ("Request was aborted."), so every
  // interrupted stream would log a spurious crash-shaped error.
  it("anthropic stream() listens for the SDK's abort event", async () => {
    anthropicStreamListeners.length = 0;
    await abortLatencyMs("anthropic", "stream");
    expect(anthropicStreamListeners).toContain("abort");
  });
});

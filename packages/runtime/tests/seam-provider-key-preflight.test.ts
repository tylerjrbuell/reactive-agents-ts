// Run: bun test packages/runtime/tests/seam-provider-key-preflight.test.ts --timeout 20000
//
// Provider-key preflight (engine/provider-key-preflight.ts): a run on a hosted
// provider with no key fails in the bootstrap lifecycle phase with one typed
// error, before any provider request. Pins: zero HTTP requests and the typed
// error for a keyless hosted provider; the cases that must still start
// (ollama, test, litellm with a base URL, a config key, a stored key).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Either } from "effect";
import { openProviderKeyStore, PROVIDER_KEYS_DIR_ENV } from "@reactive-agents/llm-provider";
import { AgentRunError, ProviderKeyMissingError, ReactiveAgents } from "../src/index.js";
import { asBuilderState } from "../src/builder/withers/_state.js";
import {
  providerKeyCheckFor,
  providerKeyCheckLayer,
  requireProviderKey,
} from "../src/engine/provider-key-preflight.js";

const KEY_ENVS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "GROQ_API_KEY", "XAI_API_KEY", "LITELLM_API_KEY"];
const HOSTED = [
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["openai", "OPENAI_API_KEY"],
  ["gemini", "GOOGLE_API_KEY"],
  ["groq", "GROQ_API_KEY"],
  ["xai", "XAI_API_KEY"],
] as const;

/** The Anthropic SDK's own base-URL variable. The gate never reads it (it reads the builder's `baseUrl`). */
const ANTHROPIC_BASE_URL_ENV = "ANTHROPIC_BASE_URL";

const saved = new Map<string, string | undefined>();
let storeDir = "";
let requests: string[] = [];
const realFetch = globalThis.fetch;

// The Anthropic SDK keeps the `fetch` it saw when it was first imported, so a
// `globalThis.fetch` stub set here is not called when another test file in the
// same process imported the SDK first. A loopback server stands in for the
// Anthropic API instead: the SDK is pointed at it through its own environment
// variable, and it counts and refuses every request.
let anthropicStub: Server | undefined;
let anthropicStubUrl = "";

beforeAll(async () => {
  const server = createServer((req, res) => {
    requests.push(`${anthropicStubUrl}${req.url ?? ""}`);
    req.resume();
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "refused by test" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  anthropicStub = server;
  anthropicStubUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  anthropicStub?.closeAllConnections();
  await new Promise<void>((resolve) => (anthropicStub ? anthropicStub.close(() => resolve()) : resolve()));
});

/** True when a request reached the Anthropic stand-in. */
const reachedAnthropic = (): boolean => requests.some((url) => url.startsWith(`${anthropicStubUrl}/`));

beforeEach(() => {
  storeDir = mkdtempSync(join(tmpdir(), "ra-key-preflight-"));
  // bun auto-loads the repo .env; every test starts with no key and an empty store.
  for (const name of [...KEY_ENVS, PROVIDER_KEYS_DIR_ENV, ANTHROPIC_BASE_URL_ENV]) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  process.env[PROVIDER_KEYS_DIR_ENV] = storeDir;
  process.env[ANTHROPIC_BASE_URL_ENV] = anthropicStubUrl;
  // Every HTTP request is counted and refused, by the loopback server above or
  // by this stub (direct `fetch` callers); nothing leaves the machine.
  requests = [];
  globalThis.fetch = ((input: Parameters<typeof fetch>[0]) => {
    requests.push(String(input instanceof Request ? input.url : input));
    return Promise.resolve(
      new Response(JSON.stringify({ error: { type: "authentication_error", message: "refused by test" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(storeDir, { recursive: true, force: true });
});

/** The gate's own verdict for a builder: the env var it needs, or none. */
const checkOf = (builder: ReturnType<typeof ReactiveAgents.create>) => providerKeyCheckFor(asBuilderState(builder));

const rejectionOf = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => undefined,
    (e: unknown) => e,
  );

/** The tagged error behind a `run()` rejection (`AgentRunError.cause` keeps it). */
const taggedBehind = (failure: unknown): unknown =>
  (failure as { cause?: { _originalTaggedError?: unknown } } | undefined)?.cause?._originalTaggedError;

describe("provider-key preflight", () => {
  it("RED-ON-CUT: hosted provider with no key rejects with the typed error and makes zero requests", async () => {
    const agent = await ReactiveAgents.create().withName("no-key").withProvider("anthropic").withMaxIterations(1).build();
    try {
      const failure = await rejectionOf(agent.run("Say hi"));
      expect(requests).toEqual([]);
      expect(failure).toBeInstanceOf(AgentRunError);
      const tagged = taggedBehind(failure);
      expect(tagged).toBeInstanceOf(ProviderKeyMissingError);
      expect((tagged as ProviderKeyMissingError).provider).toBe("anthropic");
      expect((tagged as ProviderKeyMissingError).envVar).toBe("ANTHROPIC_API_KEY");
      // The one line an uncaught rejection prints carries the whole fix.
      const line = (failure as Error).message;
      expect(line).not.toContain("\n");
      expect(line).toContain("ANTHROPIC_API_KEY");
      expect(line).toContain("rax keys set anthropic");
      expect(line).toContain('"ollama"');
      expect(line).not.toContain("...");
      expect((failure as Error).stack).toBe(`AgentRunError: ${line}`);
    } finally {
      await agent.dispose();
    }
  });

  it("runStream: the same run ends with the message and makes zero requests", async () => {
    const agent = await ReactiveAgents.create().withName("no-key-stream").withProvider("anthropic").withMaxIterations(1).build();
    try {
      const seen: string[] = [];
      const failure = await (async () => {
        try {
          for await (const event of agent.runStream("Say hi")) seen.push(JSON.stringify(event));
          return undefined;
        } catch (e) {
          return e;
        }
      })();
      expect(requests).toEqual([]);
      expect(`${String((failure as Error | undefined)?.message)} ${seen.join(" ")}`).toContain("Missing ANTHROPIC_API_KEY");
    } finally {
      await agent.dispose();
    }
  });

  it("names each hosted provider's env var", () => {
    for (const [provider, envVar] of HOSTED) {
      expect(checkOf(ReactiveAgents.create().withProvider(provider))).toEqual({ provider, envVar });
    }
  });

  it("the gate reads the environment at run start, and a blank value is no key", async () => {
    const layer = providerKeyCheckLayer({ provider: "openai", envVar: "OPENAI_API_KEY" });
    const verdict = () => Effect.runPromise(Effect.either(requireProviderKey.pipe(Effect.provide(layer))));
    expect(Either.isLeft(await verdict())).toBe(true);
    process.env.OPENAI_API_KEY = "   ";
    expect(Either.isLeft(await verdict())).toBe(true);
    process.env.OPENAI_API_KEY = "sk-set-after-build";
    expect(Either.isRight(await verdict())).toBe(true);
    // No check provided (createRuntime() used directly): the gate is a no-op.
    expect(Either.isRight(await Effect.runPromise(Effect.either(requireProviderKey)))).toBe(true);
  });
});

describe("provider-key preflight: runs that must still start", () => {
  it("provider 'test' runs to a result", async () => {
    expect(checkOf(ReactiveAgents.create().withProvider("test"))).toBeUndefined();
    const agent = await ReactiveAgents.create().withName("t").withTestScenario([{ text: "hello" }]).build();
    try {
      const result = await agent.run("Say hi");
      expect(result.success).toBe(true);
    } finally {
      await agent.dispose();
    }
  });

  it("provider 'ollama' is never gated", () => {
    expect(checkOf(ReactiveAgents.create().withProvider("ollama"))).toBeUndefined();
  });

  it("litellm with a base URL reaches its endpoint", async () => {
    const builder = ReactiveAgents.create().withName("l").withProvider("litellm", { baseUrl: "http://127.0.0.1:9/v1" }).withModel("local-model").withMaxIterations(1);
    expect(checkOf(builder)).toBeUndefined();
    const agent = await builder.build();
    try {
      const failure = await rejectionOf(agent.run("Say hi"));
      expect(requests.some((url) => url.startsWith("http://127.0.0.1:9/v1"))).toBe(true);
      expect(taggedBehind(failure)).not.toBeInstanceOf(ProviderKeyMissingError);
    } finally {
      await agent.dispose();
    }
  });

  it("a key supplied in config reaches the provider", async () => {
    const builder = ReactiveAgents.create().withName("c").withProvider("anthropic", { apiKey: "sk-ant-config-key" }).withMaxIterations(1);
    expect(checkOf(builder)).toBeUndefined();
    const agent = await builder.build();
    try {
      const failure = await rejectionOf(agent.run("Say hi"));
      expect(reachedAnthropic()).toBe(true);
      expect(taggedBehind(failure)).not.toBeInstanceOf(ProviderKeyMissingError);
    } finally {
      await agent.dispose();
    }
  });

  it("a key in the per-user store (useStoredKey) reaches the provider", async () => {
    expect(Either.isRight(openProviderKeyStore({ dir: storeDir }).set("anthropic", "sk-ant-stored-0123456789abcdef"))).toBe(true);
    const builder = ReactiveAgents.create().withName("s").withProvider("anthropic", { useStoredKey: true }).withMaxIterations(1);
    expect(checkOf(builder)).toBeUndefined();
    const agent = await builder.build();
    try {
      const failure = await rejectionOf(agent.run("Say hi"));
      expect(reachedAnthropic()).toBe(true);
      expect(taggedBehind(failure)).not.toBeInstanceOf(ProviderKeyMissingError);
    } finally {
      await agent.dispose();
    }
  });

  it("a key in the environment passes the gate", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-env-key";
    const agent = await ReactiveAgents.create().withName("e").withProvider("anthropic").withMaxIterations(1).build();
    try {
      const failure = await rejectionOf(agent.run("Say hi"));
      expect(reachedAnthropic()).toBe(true);
      expect(taggedBehind(failure)).not.toBeInstanceOf(ProviderKeyMissingError);
    } finally {
      await agent.dispose();
    }
  });

  it("a replay LLM or a fallback chain is never gated", () => {
    expect(checkOf(ReactiveAgents.create().withProvider("anthropic").withFallbacks({ providers: ["anthropic", "ollama"] }))).toBeUndefined();
    expect(checkOf(ReactiveAgents.create().withProvider("openai", { baseUrl: "http://127.0.0.1:9/v1" }))).toBeUndefined();
  });
});

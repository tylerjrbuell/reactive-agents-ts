// packages/llm-provider/tests/capability-fallback-warning.test.ts
// Run: bun test packages/llm-provider/tests/capability-fallback-warning.test.ts --timeout 15000
//
// The capability fallback warning is user-facing. Two cases:
//   1. Ollama model not pulled (/api/show answers 404): no fallback warning at
//      all; the provider's "Run: ollama pull <model>" error is the remedy.
//   2. Model present but unknown to the capability registry: the warning says
//      what the user can do; the STATIC_CAPABILITIES table hint (contributor
//      advice) appears only under REACTIVE_AGENTS_DEBUG.
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { primeCapability } from "../src/capability-prime.js";
import {
  _resetProbedRegistryForTesting,
  formatCapabilityFallbackWarning,
  warnCapabilityFallback,
} from "../src/capability-resolver.js";
import { _resetProbeCacheForTesting, probeOllamaCapability } from "../src/providers/local-probe.js";

const realFetch = globalThis.fetch;
const realDebug = process.env.REACTIVE_AGENTS_DEBUG;

type MockFetch = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;
const installMockFetch = (handler: MockFetch): typeof fetch =>
  Object.assign(handler, { preconnect: realFetch.preconnect });

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realDebug === undefined) delete process.env.REACTIVE_AGENTS_DEBUG;
  else process.env.REACTIVE_AGENTS_DEBUG = realDebug;
  _resetProbedRegistryForTesting();
  _resetProbeCacheForTesting();
});

/** Ollama's real answer for a model that is not pulled. */
function stubShowNotFound(): void {
  globalThis.fetch = installMockFetch(async (url, init) => {
    expect(String(url)).toContain("/api/show");
    const name = JSON.parse(String(init?.body ?? "{}")).name as string;
    return new Response(JSON.stringify({ error: `model '${name}' not found` }), { status: 404 });
  });
}

describe("capability fallback warning — Ollama model not pulled", () => {
  it("discovery after a 404 probe emits no warning mentioning STATIC_CAPABILITIES", async () => {
    stubShowNotFound();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await primeCapability("ollama", "nosuchmodel-prime:1b", { endpoint: "http://x:11434" });
      const texts = warn.mock.calls.map((c) => String(c[0]));
      expect(texts.filter((t) => t.includes("STATIC_CAPABILITIES"))).toEqual([]);
      expect(texts.filter((t) => t.includes("nosuchmodel-prime:1b"))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("the provider path (probe 404, then warnCapabilityFallback) stays silent even in debug", async () => {
    stubShowNotFound();
    process.env.REACTIVE_AGENTS_DEBUG = "1";
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await probeOllamaCapability("nosuchmodel-local:1b", "http://x:11434")).toBeNull();
      warnCapabilityFallback("ollama", "nosuchmodel-local:1b");
      const texts = warn.mock.calls.map((c) => String(c[0]));
      expect(texts.filter((t) => t.includes("STATIC_CAPABILITIES"))).toEqual([]);
      expect(texts.filter((t) => t.includes("nosuchmodel-local:1b"))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("an unreachable server (no 404) still warns, without contributor advice", async () => {
    globalThis.fetch = installMockFetch(async () => Promise.reject("ECONNREFUSED"));
    delete process.env.REACTIVE_AGENTS_DEBUG;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await probeOllamaCapability("offline-model:1b", "http://x:11434")).toBeNull();
      warnCapabilityFallback("ollama", "offline-model:1b");
      const texts = warn.mock.calls.map((c) => String(c[0])).filter((t) => t.includes("offline-model:1b"));
      expect(texts.length).toBe(1);
      expect(texts[0]).toContain("OLLAMA_HOST");
      expect(texts[0]).not.toContain("STATIC_CAPABILITIES");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("capability fallback warning — model present but unregistered", () => {
  it("tells the user what they can do and hides the table hint by default", () => {
    delete process.env.REACTIVE_AGENTS_DEBUG;
    const text = formatCapabilityFallbackWarning("ollama", "brand-new:7b");
    expect(text).toContain("No capability data for ollama/brand-new:7b");
    expect(text).toContain("conservative defaults");
    expect(text).toContain("{ numCtx } on .withModel()");
    expect(text).not.toContain("STATIC_CAPABILITIES");
  });

  it("shows the STATIC_CAPABILITIES hint to contributors under REACTIVE_AGENTS_DEBUG", () => {
    process.env.REACTIVE_AGENTS_DEBUG = "1";
    const text = formatCapabilityFallbackWarning("ollama", "brand-new:7b");
    expect(text).toContain("[debug]");
    expect(text).toContain("STATIC_CAPABILITIES");
  });
});

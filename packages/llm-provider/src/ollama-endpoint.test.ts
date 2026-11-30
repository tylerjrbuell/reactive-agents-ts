// Run: bun test packages/llm-provider/src/ollama-endpoint.test.ts
//
// `OLLAMA_HOST` is the env var Ollama's own CLI and docs use. The framework read
// only `OLLAMA_ENDPOINT`, so an app that set the canonical name was silently
// ignored: the capability probe, the build-time connection check and the actual
// LLM call all went to localhost instead (2026-07-22, found dogfooding FORGE —
// its Docker config sets `OLLAMA_HOST: http://host.docker.internal:11434`, so
// inside the container every one of those hit nothing, the capability fell back
// to the conservative 2048/none entry, and `.withStrictValidation()` failed the
// build with a message about the MODEL rather than the endpoint).
import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import { DEFAULT_OLLAMA_ENDPOINT, resolveOllamaEndpoint, resolveOllamaTarget } from "./ollama-endpoint.js";

const VARS = ["OLLAMA_ENDPOINT", "OLLAMA_HOST", "OLLAMA_BASE", "OLLAMA_API_KEY"] as const;

// Save and clear BEFORE each case: the ambient environment (e.g. `bun run repo ci`
// sets OLLAMA_HOST=http://127.0.0.1:9) must not leak into the first case, and the
// caller's values are restored afterwards so later test files see them unchanged.
const saved: Partial<Record<(typeof VARS)[number], string>> = {};

beforeEach(() => {
  for (const v of VARS) {
    saved[v] = process.env[v];
    delete process.env[v];
  }
});

afterEach(() => {
  for (const v of VARS) {
    const value = saved[v];
    if (value === undefined) delete process.env[v];
    else process.env[v] = value;
  }
});

describe("resolveOllamaEndpoint", () => {
  it("defaults to localhost", () => {
    expect(resolveOllamaEndpoint()).toBe("http://localhost:11434");
  });

  it("honours OLLAMA_HOST", () => {
    process.env.OLLAMA_HOST = "http://host.docker.internal:11434";
    expect(resolveOllamaEndpoint()).toBe("http://host.docker.internal:11434");
  });

  it("adds the scheme Ollama's own CLI convention omits", () => {
    // `OLLAMA_HOST=127.0.0.1:11434` is the documented form for `ollama serve`.
    process.env.OLLAMA_HOST = "127.0.0.1:11434";
    expect(resolveOllamaEndpoint()).toBe("http://127.0.0.1:11434");
  });

  it("prefers an explicit argument over every env var", () => {
    process.env.OLLAMA_HOST = "http://from-env:11434";
    expect(resolveOllamaEndpoint("http://explicit:11434")).toBe("http://explicit:11434");
  });

  it("prefers OLLAMA_ENDPOINT over OLLAMA_HOST (existing configs keep winning)", () => {
    process.env.OLLAMA_ENDPOINT = "http://endpoint:11434";
    process.env.OLLAMA_HOST = "http://host:11434";
    expect(resolveOllamaEndpoint()).toBe("http://endpoint:11434");
  });

  it("falls back to OLLAMA_BASE (the calibration runner's historical name)", () => {
    process.env.OLLAMA_BASE = "http://base:11434";
    expect(resolveOllamaEndpoint()).toBe("http://base:11434");
  });

  it("ignores blank values instead of resolving to an empty host", () => {
    process.env.OLLAMA_ENDPOINT = "   ";
    process.env.OLLAMA_HOST = "http://host:11434";
    expect(resolveOllamaEndpoint()).toBe("http://host:11434");
  });

  it("trims a trailing slash so callers can concatenate paths", () => {
    process.env.OLLAMA_HOST = "http://host:11434/";
    expect(resolveOllamaEndpoint()).toBe("http://host:11434");
  });
});

// An injected env is the ONLY env source. The CLI's agent-file endpoint check
// injects one; ambient `OLLAMA_HOST` (set by `bun run repo ci`) once leaked
// through and made a matching localhost endpoint look foreign (c33632d07).
describe("injected env", () => {
  it("resolveOllamaEndpoint: an injected env wins over ambient process.env", () => {
    process.env.OLLAMA_ENDPOINT = "http://ambient-endpoint:1";
    process.env.OLLAMA_HOST = "http://ambient-host:1";
    process.env.OLLAMA_BASE = "http://ambient-base:1";
    expect(resolveOllamaEndpoint(undefined, { OLLAMA_HOST: "injected:2" })).toBe("http://injected:2");
    // Empty injected env: default, never the ambient values.
    expect(resolveOllamaEndpoint(undefined, {})).toBe(DEFAULT_OLLAMA_ENDPOINT);
  });

  it("resolveOllamaEndpoint: omitted env still reads process.env", () => {
    process.env.OLLAMA_HOST = "http://ambient-host:1";
    expect(resolveOllamaEndpoint()).toBe("http://ambient-host:1");
    expect(resolveOllamaEndpoint(undefined, process.env)).toBe("http://ambient-host:1");
  });

  it("resolveOllamaTarget: endpoint and OLLAMA_API_KEY come only from the injected env", () => {
    process.env.OLLAMA_HOST = "https://ambient.example";
    process.env.OLLAMA_API_KEY = "ambient-key";
    const empty = resolveOllamaTarget({ env: {} });
    expect(empty.endpoint).toBe(DEFAULT_OLLAMA_ENDPOINT);
    expect(empty.apiKey).toBeUndefined();
    const injected = resolveOllamaTarget({
      env: { OLLAMA_HOST: "https://injected.example", OLLAMA_API_KEY: "injected-key" },
    });
    expect(injected.endpoint).toBe("https://injected.example");
    expect(injected.headers).toEqual({ Authorization: "Bearer injected-key" });
  });

  it("resolveOllamaTarget: omitted env still reads process.env", () => {
    process.env.OLLAMA_HOST = "https://ambient.example";
    process.env.OLLAMA_API_KEY = "ambient-key";
    const t = resolveOllamaTarget();
    expect(t.endpoint).toBe("https://ambient.example");
    expect(t.apiKey).toBe("ambient-key");
  });
});

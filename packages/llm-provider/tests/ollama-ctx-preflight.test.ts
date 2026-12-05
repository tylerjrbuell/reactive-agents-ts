// Run: bun test packages/llm-provider/tests/ollama-ctx-preflight.test.ts --timeout 15000
//
// Preflight: warn once when /api/ps shows a loaded context smaller than the
// requested num_ctx. Best effort; stubbed fetch, no live calls.

import { describe, it, expect, beforeEach } from "bun:test";
import {
  runOllamaCtxPreflight,
  watchOllamaLoadedCtx,
  resetOllamaCtxPreflightForTests,
} from "../src/providers/ollama-ctx-preflight.js";

const target = { model: "qwen3:14b", endpoint: "http://localhost:11434/" };
type FetchDouble = (input: string, init?: RequestInit) => Promise<Response>;
const jsonResponse = (body: unknown, ok = true): Response =>
  new Response(JSON.stringify(body), { status: ok ? 200 : 500 });
const psResponse = (models: unknown[], ok = true): FetchDouble => async () => jsonResponse({ models }, ok);

type Warn = Record<string, string | number>;

beforeEach(() => resetOllamaCtxPreflightForTests());

describe("Ollama loaded-context preflight", () => {
  it("warns with the remedy when loaded context < requested num_ctx", async () => {
    const warns: Warn[] = [];
    const r = await runOllamaCtxPreflight(16384, target, {
      fetchImpl: psResponse([{ name: "qwen3:14b", context_length: 4096 }]),
      delaysMs: [0],
      onWarn: (f) => warns.push(f),
    });
    expect(r).toBe("mismatch");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ requestedNumCtx: 16384, loadedContextLength: 4096 });
    expect(String(warns[0]!.remedy)).toContain("OLLAMA_CONTEXT_LENGTH");
  });

  it("no warning when loaded context covers the request", async () => {
    const warns: Warn[] = [];
    const r = await runOllamaCtxPreflight(8192, target, {
      fetchImpl: psResponse([{ model: "qwen3:14b:latest", context_length: 8192 }]),
      delaysMs: [0],
      onWarn: (f) => warns.push(f),
    });
    expect(r).toBe("ok");
    expect(warns).toHaveLength(0);
  });

  it("re-probes until the model is loaded", async () => {
    let calls = 0;
    const f: FetchDouble = async () => {
      calls += 1;
      const models = calls < 2 ? [] : [{ name: "qwen3:14b", context_length: 2048 }];
      return jsonResponse({ models });
    };
    const r = await runOllamaCtxPreflight(8192, target, { fetchImpl: f, delaysMs: [0, 0, 0], onWarn: () => {} });
    expect(r).toBe("mismatch");
    expect(calls).toBe(2);
  });

  it("never throws: fetch failure, non-OK and missing context_length give 'unknown'", async () => {
    const boom: FetchDouble = async () => {
      throw new Error("refused");
    };
    expect(await runOllamaCtxPreflight(8192, target, { fetchImpl: boom, delaysMs: [0] })).toBe("unknown");
    expect(await runOllamaCtxPreflight(8192, target, { fetchImpl: psResponse([], false), delaysMs: [0] })).toBe("unknown");
    expect(
      await runOllamaCtxPreflight(8192, target, { fetchImpl: psResponse([{ name: "qwen3:14b" }]), delaysMs: [0] }),
    ).toBe("unknown");
  });

  it("watchOllamaLoadedCtx passes num_ctx through and checks once per triple", async () => {
    let calls = 0;
    const f: FetchDouble = async () => {
      calls += 1;
      return jsonResponse({ models: [{ name: "qwen3:14b", context_length: 99999 }] });
    };
    const opts = { fetchImpl: f, delaysMs: [0] };
    expect(watchOllamaLoadedCtx(4096, target, opts)).toBe(4096);
    expect(watchOllamaLoadedCtx(4096, target, opts)).toBe(4096);
    expect(watchOllamaLoadedCtx(undefined, target, opts)).toBeUndefined();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
  });
});

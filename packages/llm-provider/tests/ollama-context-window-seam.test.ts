// Run: bun test packages/llm-provider/tests/ollama-context-window-seam.test.ts --timeout 15000
//
// Seam pin for the Ollama working-context-window resolution
// (providers/ollama-context-window.ts) and its wiring into the /api/show
// capability probe (providers/local-probe.ts).
//
// Decision rule (ranked; explicit per-request / per-agent numCtx still wins
// above all of these in local.ts resolveOllamaNumCtx — pinned separately in
// num-ctx-wiring.test.ts):
//   1. Modelfile `num_ctx` from /api/show `parameters` (what the server runs
//      for this model when a request omits num_ctx), bounded by native.
//   2. A loaded runner's `context_length` from /api/ps (the server is running
//      the model at that size, so it fits memory), only when it is LARGER
//      than the fallback, bounded by native.
//   3. Fallback when nothing is measured: min(native, 32768).
//
// Also pins the probe's tier from measured parameter size (owner decision
// 2026-12-05): under 7B -> "local", 7B and up -> "mid", unmeasured -> "local".
// The tier selects the context profile downstream, so it is load-bearing.
//
// Fixtures mirror Ollama 0.40.21 responses captured read-only on 2026-12-05.

import { describe, it, expect, mock, afterEach, beforeEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bucketOllamaDemandNumCtx,
  estimateOllamaRequestTokens,
  OLLAMA_DEMAND_8K_THRESHOLD,
  OLLAMA_DEMAND_16K_THRESHOLD,
  resolveOllamaCallNumCtx,
  resolveOllamaRecommendedNumCtx,
  parseModelfileNumCtx,
  OLLAMA_UNMEASURED_NUM_CTX_CEILING,
} from "../src/providers/ollama-context-window.js";
import {
  _resetProbeCacheForTesting,
  probeOllamaCapability,
  tierFromParameterSize,
  OLLAMA_MID_TIER_MIN_PARAMETER_BILLIONS,
} from "../src/providers/local-probe.js";
import { setCapabilityStoreDirForTesting } from "../src/capability-store.js";
import { CURRENT_PROBE_VERSION } from "../src/capability.js";
import { fetchStub } from "./helpers/fetch-stub.js";

// /api/show for qwen4:latest (56.4B, Q4_K_M), trimmed to the fields the probe reads.
const QWEN4_SHOW = {
  capabilities: ["completion", "vision", "tools", "thinking"],
  details: { family: "qwen4exp", parameter_size: "56.4B", quantization_level: "Q4_K_M" },
  model_info: {
    "general.parameter_count": 56376690560,
    "qwen4exp.context_length": 1048576,
    "qwen4exp.block_count": 41,
    "qwen4exp.attention.head_count_kv": 2,
  },
  parameters:
    "draft_num_predict              4\nmin_p                          0\ntemperature                    1\ntop_k                          20\ntop_p                          0.95",
};

// A small-model shape (1.7B, native context 40960).
const SMALL_SHOW = {
  capabilities: ["completion", "tools"],
  details: { family: "qwen3", parameter_size: "1.7B", quantization_level: "Q4_K_M" },
  model_info: { "qwen3.context_length": 40960 },
  parameters: "temperature                    0.6",
};

function psBody(model: string, contextLength: number): string {
  return JSON.stringify({
    models: [{ name: model, model, size: 40_000_000_000, size_vram: 13_000_000_000, context_length: contextLength }],
  });
}

let storeDir: string;
let originalFetch: typeof fetch;

beforeEach(() => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ra-ollama-ctx-window-"));
  setCapabilityStoreDirForTesting(storeDir);
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  _resetProbeCacheForTesting();
  setCapabilityStoreDirForTesting(null);
  fs.rmSync(storeDir, { recursive: true, force: true });
});

function serve(show: object, ps: string = JSON.stringify({ models: [] })) {
  const calls: string[] = [];
  const fn = mock(async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/api/ps")) return new Response(ps, { status: 200 });
    if (url.endsWith("/api/tags")) return new Response(JSON.stringify({ models: [] }), { status: 200 });
    return new Response(JSON.stringify(show), { status: 200 });
  });
  globalThis.fetch = fetchStub(fn);
  return calls;
}

describe("resolveOllamaRecommendedNumCtx (pure decision rule)", () => {
  it("fallback when nothing is measured: min(native, 32768)", () => {
    expect(resolveOllamaRecommendedNumCtx({ nativeContextLength: 1048576 })).toEqual({
      numCtx: OLLAMA_UNMEASURED_NUM_CTX_CEILING,
      source: "fallback",
    });
    expect(resolveOllamaRecommendedNumCtx({ nativeContextLength: 8192 })).toEqual({
      numCtx: 8192,
      source: "fallback",
    });
  });

  it("Modelfile num_ctx wins over the fallback in both directions, bounded by native", () => {
    expect(
      resolveOllamaRecommendedNumCtx({ nativeContextLength: 1048576, modelfileNumCtx: 131072 }),
    ).toEqual({ numCtx: 131072, source: "modelfile" });
    expect(
      resolveOllamaRecommendedNumCtx({ nativeContextLength: 1048576, modelfileNumCtx: 8192 }),
    ).toEqual({ numCtx: 8192, source: "modelfile" });
    expect(
      resolveOllamaRecommendedNumCtx({ nativeContextLength: 40960, modelfileNumCtx: 131072 }),
    ).toEqual({ numCtx: 40960, source: "modelfile" });
  });

  it("a loaded runner only RAISES past the fallback (proof of fit), bounded by native", () => {
    expect(
      resolveOllamaRecommendedNumCtx({ nativeContextLength: 1048576, loadedContextLength: 131072 }),
    ).toEqual({ numCtx: 131072, source: "loaded-runner" });
    // A runner loaded with the server's small VRAM default does not shrink us.
    expect(
      resolveOllamaRecommendedNumCtx({ nativeContextLength: 1048576, loadedContextLength: 4096 }),
    ).toEqual({ numCtx: OLLAMA_UNMEASURED_NUM_CTX_CEILING, source: "fallback" });
    expect(
      resolveOllamaRecommendedNumCtx({ nativeContextLength: 40960, loadedContextLength: 262144 }),
    ).toEqual({ numCtx: 40960, source: "loaded-runner" });
  });

  it("Modelfile num_ctx outranks a loaded runner", () => {
    expect(
      resolveOllamaRecommendedNumCtx({
        nativeContextLength: 1048576,
        modelfileNumCtx: 65536,
        loadedContextLength: 262144,
      }),
    ).toEqual({ numCtx: 65536, source: "modelfile" });
  });
});

describe("tierFromParameterSize (pure rule: < 7B local, >= 7B mid, unmeasured local)", () => {
  it("boundary and both sides", () => {
    expect(tierFromParameterSize("56.4B")).toBe("mid");
    expect(tierFromParameterSize("7.0B")).toBe("mid");
    expect(tierFromParameterSize("7B")).toBe("mid");
    expect(tierFromParameterSize("6.9B")).toBe("local");
    expect(tierFromParameterSize("1.7B")).toBe("local");
    expect(OLLAMA_MID_TIER_MIN_PARAMETER_BILLIONS).toBe(7);
  });
  it("probe version is 4 so rows probed under the all-'local' rule re-probe", () => {
    expect(CURRENT_PROBE_VERSION).toBe(4);
  });
  it("unparseable or missing size stays 'local'", () => {
    expect(tierFromParameterSize("unknown")).toBe("local");
    expect(tierFromParameterSize(undefined)).toBe("local");
    expect(tierFromParameterSize("")).toBe("local");
  });
});

describe("parseModelfileNumCtx", () => {
  it("reads num_ctx from the /api/show parameters block", () => {
    expect(parseModelfileNumCtx("temperature 1\nnum_ctx                        65536\ntop_k 20")).toBe(65536);
  });
  it("is undefined when absent or malformed", () => {
    expect(parseModelfileNumCtx(QWEN4_SHOW.parameters)).toBeUndefined();
    expect(parseModelfileNumCtx("num_ctx abc")).toBeUndefined();
    expect(parseModelfileNumCtx("num_ctx 0")).toBeUndefined();
    expect(parseModelfileNumCtx(undefined)).toBeUndefined();
  });
});

describe("probeOllamaCapability wiring (qwen4 /api/show shape)", () => {
  it("qwen4 not loaded, no Modelfile num_ctx: conservative fallback 32768", async () => {
    serve(QWEN4_SHOW);
    const cap = await probeOllamaCapability("qwen4:latest", "http://localhost:11434");
    expect(cap!.maxContextTokens).toBe(1048576);
    expect(cap!.recommendedNumCtx).toBe(32768);
  });

  it("qwen4 loaded by the server at 131072: probe adopts the measured fit", async () => {
    serve(QWEN4_SHOW, psBody("qwen4:latest", 131072));
    const cap = await probeOllamaCapability("qwen4:latest", "http://localhost:11434");
    expect(cap!.recommendedNumCtx).toBe(131072);
  });

  it("qwen4 with a Modelfile num_ctx: probe uses it", async () => {
    serve({ ...QWEN4_SHOW, parameters: `${QWEN4_SHOW.parameters}\nnum_ctx                        65536` });
    const cap = await probeOllamaCapability("qwen4:latest", "http://localhost:11434");
    expect(cap!.recommendedNumCtx).toBe(65536);
  });

  it("small model: never exceeds native context_length even when the runner is larger", async () => {
    serve(SMALL_SHOW, psBody("small:1.7b", 262144));
    const cap = await probeOllamaCapability("small:1.7b", "http://localhost:11434");
    expect(cap!.maxContextTokens).toBe(40960);
    expect(cap!.recommendedNumCtx).toBe(40960);
    expect(cap!.parameterSizeBillions).toBe(1.7);
  });

  it("skips /api/ps when the answer cannot change (Modelfile set, or native within fallback)", async () => {
    const calls = serve({ ...SMALL_SHOW, model_info: { "qwen3.context_length": 32768 } });
    await probeOllamaCapability("tiny:1b", "http://localhost:11434");
    expect(calls.some((u) => u.endsWith("/api/ps"))).toBe(false);
  });

  it("tier from measured size: qwen4 (56.4B) probes as 'mid'", async () => {
    serve(QWEN4_SHOW);
    const cap = await probeOllamaCapability("qwen4:latest", "http://localhost:11434");
    expect(cap!.parameterSizeBillions).toBe(56.4);
    expect(cap!.tier).toBe("mid");
  });

  it("tier from measured size: 1.7B probes as 'local'", async () => {
    serve(SMALL_SHOW);
    const cap = await probeOllamaCapability("small:1.7b", "http://localhost:11434");
    expect(cap!.tier).toBe("local");
  });

  it("tier from measured size: unmeasured ('unknown' or missing) probes as 'local'", async () => {
    serve({ ...QWEN4_SHOW, details: { family: "qwen4exp", parameter_size: "unknown" } });
    const unknown = await probeOllamaCapability("qwen4:unknown", "http://localhost:11434");
    expect(unknown!.parameterSizeBillions).toBeUndefined();
    expect(unknown!.tier).toBe("local");
    _resetProbeCacheForTesting();
    serve({ ...QWEN4_SHOW, details: { family: "qwen4exp" } });
    const missing = await probeOllamaCapability("qwen4:missing", "http://localhost:11434");
    expect(missing!.tier).toBe("local");
  });

  it("an unreachable /api/ps never fails the probe", async () => {
    const fn = mock(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/ps")) throw new TypeError("connection refused");
      return new Response(JSON.stringify(QWEN4_SHOW), { status: 200 });
    });
    globalThis.fetch = fetchStub(fn);
    const cap = await probeOllamaCapability("qwen4:latest", "http://localhost:11434");
    expect(cap!.recommendedNumCtx).toBe(32768);
  });
});

describe("coarse demand-driven num_ctx buckets (ollama-context-window seam)", () => {
  it("steps cleanly across 8192 / 16384 / 32768 thresholds and respects ceiling", () => {
    expect(bucketOllamaDemandNumCtx(500, 32768)).toBe(8192);
    expect(bucketOllamaDemandNumCtx(OLLAMA_DEMAND_8K_THRESHOLD - 1, 32768)).toBe(8192);
    expect(bucketOllamaDemandNumCtx(OLLAMA_DEMAND_8K_THRESHOLD, 32768)).toBe(16384);
    expect(bucketOllamaDemandNumCtx(OLLAMA_DEMAND_16K_THRESHOLD - 1, 32768)).toBe(16384);
    expect(bucketOllamaDemandNumCtx(OLLAMA_DEMAND_16K_THRESHOLD, 32768)).toBe(32768);
    expect(bucketOllamaDemandNumCtx(25000, 32768)).toBe(32768);
    // Bounded by small fallback ceiling (unknown model: 2048).
    expect(bucketOllamaDemandNumCtx(500, 2048)).toBe(2048);
    // Large measured ceiling (> 32768) still available when demand exceeds 32K threshold.
    expect(bucketOllamaDemandNumCtx(31000, 65536)).toBe(65536);
  });

  it("resolveOllamaCallNumCtx honors request.numCtx, explicitNumCtx, and numCtxPolicy='fixed'", () => {
    const smallReq = { messages: [{ role: "user" as const, content: "hi" }] };
    const cap = { recommendedNumCtx: 32768 };

    expect(resolveOllamaCallNumCtx(smallReq, { defaultMaxTokens: 1536 }, cap)).toBe(8192);
    expect(resolveOllamaCallNumCtx({ ...smallReq, numCtx: 12288 }, { explicitNumCtx: 65536 }, cap)).toBe(12288);
    expect(resolveOllamaCallNumCtx(smallReq, { explicitNumCtx: 65536 }, cap)).toBe(65536);
    expect(resolveOllamaCallNumCtx({ ...smallReq, numCtxPolicy: "fixed" }, { defaultMaxTokens: 512 }, cap)).toBe(32768);
    expect(resolveOllamaCallNumCtx(smallReq, { numCtxPolicy: "fixed", defaultMaxTokens: 512 }, cap)).toBe(32768);
  });

  it("estimateOllamaRequestTokens counts messages, systemPrompt, tools, and output budget", () => {
    const small = estimateOllamaRequestTokens(
      { systemPrompt: "sys", messages: [{ role: "user", content: "hello" }] },
      1536,
    );
    expect(small).toBeGreaterThan(1536);
    expect(small).toBeLessThan(OLLAMA_DEMAND_8K_THRESHOLD);

    const medium = estimateOllamaRequestTokens(
      { messages: [{ role: "user", content: "x".repeat(24_000) }] },
      1536,
    );
    expect(medium).toBeGreaterThanOrEqual(OLLAMA_DEMAND_8K_THRESHOLD);
    expect(medium).toBeLessThan(OLLAMA_DEMAND_16K_THRESHOLD);
  });

  it("coarse buckets are monotone non-decreasing across a growing multi-turn run (8192 -> 16384 -> 32768)", () => {
    const cap = { recommendedNumCtx: 32_768 };
    const cfg = { defaultMaxTokens: 1536 };
    const turns = [
      [{ role: "user" as const, content: "turn 1" }],
      [
        { role: "user" as const, content: "turn 1" },
        { role: "assistant" as const, content: "a".repeat(20_000) },
      ],
      [
        { role: "user" as const, content: "turn 1" },
        { role: "assistant" as const, content: "a".repeat(20_000) },
        { role: "user" as const, content: "b".repeat(40_000) },
      ],
    ];
    const resolved = turns.map((messages) => resolveOllamaCallNumCtx({ messages }, cfg, cap)!);
    expect(resolved).toEqual([8192, 16384, 32768]);
    for (let i = 1; i < resolved.length; i++) {
      expect(resolved[i]!).toBeGreaterThanOrEqual(resolved[i - 1]!);
    }
  });
});

// packages/llm-provider/src/providers/ollama-context-window.ts
//
// Working context window (`recommendedNumCtx`) for an Ollama-served model,
// resolved from facts the server reports instead of one fixed guess.
//
// What Ollama 0.40.21 exposes (read-only, checked 2026-12-05):
//   - /api/show model_info `<arch>.context_length`: the NATIVE (trained)
//     window. A hard upper bound, not a memory fit.
//   - /api/show `parameters`: the Modelfile block. `num_ctx` there is what
//     the server runs for this model when a request omits num_ctx.
//   - /api/ps per loaded runner: `context_length`, `size`, `size_vram`. A
//     runner at N tokens proves N fits this host's memory.
//   - NOT exposed by any API: free/total VRAM, OLLAMA_CONTEXT_LENGTH, or the
//     server's VRAM-based default (4k/32k/256k). These become visible only
//     through a loaded runner's /api/ps `context_length`.
//
// Decision rule (explicit per-request / per-agent numCtx outranks all of
// this in local.ts `resolveOllamaNumCtx`):
//   1. Modelfile num_ctx, bounded by native.
//   2. Loaded-runner context_length, only when it RAISES past the fallback
//      (a runner loaded at the server's small default proves nothing about
//      larger windows), bounded by native.
//   3. Fallback, used only when nothing is measured: min(native, 32768).
//      32768 is a guess about local memory, not a measurement.

import { loadedContextLength } from "./ollama-ctx-preflight.js";
import { providerFetch } from "./proxy-fetch.js";
import type { LLMMessage } from "../types.js";
import type { ToolDefinition } from "../tool-protocol.js";

/** Fallback ceiling applied only when no server fact measures the window. */
export const OLLAMA_UNMEASURED_NUM_CTX_CEILING = 32_768;

/** Policy for Ollama `options.num_ctx` when no explicit `numCtx` is supplied. */
export type OllamaNumCtxPolicy = "demand" | "fixed";

/**
 * Coarse demand-driven `num_ctx` buckets (tokens).
 *
 * Stepping only on coarse boundaries avoids frequent KV-cache reallocations
 * while keeping small local runs off an eager 32,768 window.
 */
export const OLLAMA_DEMAND_NUM_CTX_BUCKETS = [8_192, 16_384, 32_768] as const;

/** Estimated prompt+output token thresholds for stepping between coarse buckets. */
export const OLLAMA_DEMAND_8K_THRESHOLD = 6_144;
export const OLLAMA_DEMAND_16K_THRESHOLD = 14_336;
export const OLLAMA_DEMAND_32K_THRESHOLD = 30_720;

/** Which fact decided `recommendedNumCtx`. */
export type OllamaNumCtxSource = "modelfile" | "loaded-runner" | "fallback";

/** Facts read from /api/show and /api/ps for one model. */
export interface OllamaContextFacts {
  /** `<arch>.context_length` from /api/show model_info. */
  readonly nativeContextLength: number;
  /** `num_ctx` from the /api/show Modelfile `parameters` block. */
  readonly modelfileNumCtx?: number;
  /** `context_length` of this model's loaded runner from /api/ps. */
  readonly loadedContextLength?: number;
}

/**
 * Resolve the working context window from measured facts (see the module
 * header for the rule). Pure; never exceeds `nativeContextLength`.
 */
export function resolveOllamaRecommendedNumCtx(facts: OllamaContextFacts): {
  readonly numCtx: number;
  readonly source: OllamaNumCtxSource;
} {
  const native = facts.nativeContextLength;
  if (facts.modelfileNumCtx !== undefined) {
    return { numCtx: Math.min(facts.modelfileNumCtx, native), source: "modelfile" };
  }
  const fallback = Math.min(native, OLLAMA_UNMEASURED_NUM_CTX_CEILING);
  if (facts.loadedContextLength !== undefined && facts.loadedContextLength > fallback) {
    return { numCtx: Math.min(facts.loadedContextLength, native), source: "loaded-runner" };
  }
  return { numCtx: fallback, source: "fallback" };
}

/**
 * True when /api/ps could change the answer: no Modelfile num_ctx and the
 * native window is larger than the fallback ceiling. Lets the probe skip
 * the extra request for most models.
 */
export function loadedRunnerCanRaise(facts: Omit<OllamaContextFacts, "loadedContextLength">): boolean {
  return facts.modelfileNumCtx === undefined && facts.nativeContextLength > OLLAMA_UNMEASURED_NUM_CTX_CEILING;
}

/**
 * Read `num_ctx` from the /api/show `parameters` block (one
 * `name   value` pair per line). Undefined when absent or not a positive integer.
 */
export function parseModelfileNumCtx(parameters: string | undefined): number | undefined {
  if (parameters === undefined) return undefined;
  const m = parameters.match(/^\s*num_ctx\s+(\S+)\s*$/m);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * Best-effort read of this model's loaded-runner `context_length` from
 * /api/ps. Undefined on any failure or when the model is not loaded; never
 * throws, 2s timeout.
 */
export async function fetchLoadedContextLength(
  model: string,
  baseUrl: string,
  apiKey?: string,
): Promise<number | undefined> {
  try {
    const res = await providerFetch(`${baseUrl.replace(/\/+$/, "")}/api/ps`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) return undefined;
    const loaded = loadedContextLength(await res.json(), model);
    return typeof loaded === "number" && loaded > 0 ? loaded : undefined;
  } catch {
    return undefined;
  }
}

/** Minimal request slice used to estimate prompt+output token demand for `num_ctx`. */
export type OllamaDemandNumCtxRequest = {
  readonly numCtx?: number;
  readonly numCtxPolicy?: OllamaNumCtxPolicy;
  readonly systemPrompt?: string;
  readonly messages?: readonly LLMMessage[];
  readonly tools?: readonly ToolDefinition[];
  readonly maxTokens?: number;
};

/**
 * Synchronous, zero-I/O estimate of prompt + output tokens for one Ollama call.
 *
 * Uses ~4 chars/token for message prose, ~3 chars/token for JSON tool schemas
 * and tool_use inputs, +4 framing tokens per message, plus `outputTokens`.
 */
export function estimateOllamaRequestTokens(
  request: Pick<OllamaDemandNumCtxRequest, "systemPrompt" | "messages" | "tools">,
  outputTokens: number,
): number {
  let total = Math.max(0, outputTokens);
  if (request.systemPrompt) {
    total += Math.ceil(request.systemPrompt.length / 4) + 4;
  }
  for (const msg of request.messages ?? []) {
    if (typeof msg.content === "string") {
      total += Math.ceil(msg.content.length / 4);
    } else {
      for (const block of msg.content) {
        if (block.type === "text") {
          total += Math.ceil(block.text.length / 4);
        } else if (block.type === "tool_result") {
          total += Math.ceil(block.content.length / 4);
        } else if (block.type === "tool_use") {
          total += Math.ceil(JSON.stringify(block.input).length / 3);
        }
      }
    }
    total += 4;
  }
  if (request.tools && request.tools.length > 0) {
    total += Math.ceil(JSON.stringify(request.tools).length / 3);
  }
  return total;
}

/**
 * Pick a coarse demand-driven `num_ctx` bucket bounded by `ceiling`:
 *   - `< 6144`  estimated tokens → `min(8192, ceiling)`
 *   - `< 14336` estimated tokens → `min(16384, ceiling)`
 *   - `< 30720` or `ceiling <= 32768` → `min(32768, ceiling)`
 *   - otherwise → `ceiling`
 */
export function bucketOllamaDemandNumCtx(
  estimatedTokens: number,
  ceiling: number,
): number {
  if (estimatedTokens < OLLAMA_DEMAND_8K_THRESHOLD) {
    return Math.min(OLLAMA_DEMAND_NUM_CTX_BUCKETS[0], ceiling);
  }
  if (estimatedTokens < OLLAMA_DEMAND_16K_THRESHOLD) {
    return Math.min(OLLAMA_DEMAND_NUM_CTX_BUCKETS[1], ceiling);
  }
  if (
    estimatedTokens < OLLAMA_DEMAND_32K_THRESHOLD ||
    ceiling <= OLLAMA_DEMAND_NUM_CTX_BUCKETS[2]
  ) {
    return Math.min(OLLAMA_DEMAND_NUM_CTX_BUCKETS[2], ceiling);
  }
  return ceiling;
}

/**
 * Resolve the exact `num_ctx` Ollama will use for a call, by precedence:
 *   1. `request.numCtx` (explicit per-call override)
 *   2. `config.explicitNumCtx` (explicit per-agent/run override via `.withModel({ numCtx })`)
 *   3. Ceiling `capability.recommendedNumCtx ?? config.defaultNumCtx`:
 *      - When `numCtxPolicy === "fixed"` (request or config): return ceiling directly.
 *      - Default (`"demand"`): pick a coarse bucket (8192 / 16384 / 32768) from
 *        estimated prompt + output tokens, bounded by ceiling.
 */
export function resolveOllamaCallNumCtx(
  request: OllamaDemandNumCtxRequest,
  config: {
    readonly explicitNumCtx?: number;
    readonly defaultNumCtx?: number;
    readonly numCtxPolicy?: OllamaNumCtxPolicy;
    readonly defaultMaxTokens?: number;
  },
  capability: { readonly recommendedNumCtx?: number },
  estimatedOutputTokens?: number,
): number | undefined {
  if (request.numCtx !== undefined) return request.numCtx;
  if (config.explicitNumCtx !== undefined) return config.explicitNumCtx;
  const ceiling = capability.recommendedNumCtx ?? config.defaultNumCtx;
  if (ceiling === undefined) return undefined;
  const policy: OllamaNumCtxPolicy =
    request.numCtxPolicy ?? config.numCtxPolicy ?? "demand";
  if (policy === "fixed") return ceiling;
  const outputBudget =
    estimatedOutputTokens ?? request.maxTokens ?? config.defaultMaxTokens ?? 0;
  const estimated = estimateOllamaRequestTokens(request, outputBudget);
  return bucketOllamaDemandNumCtx(estimated, ceiling);
}

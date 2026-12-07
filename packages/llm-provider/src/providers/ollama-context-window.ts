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

/** Fallback ceiling applied only when no server fact measures the window. */
export const OLLAMA_UNMEASURED_NUM_CTX_CEILING = 32_768;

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

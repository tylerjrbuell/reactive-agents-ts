// packages/llm-provider/src/providers/local-probe.ts
//
// Phase 1 Sprint 2 S2.4 (lifted forward) — Ollama capability probe via
// /api/show. Replaces the static-table band-aid for local models: any
// model the user has pulled gets its capabilities derived from Ollama's
// own report at first use, then cached so subsequent requests skip the
// probe.
//
// Wave 2a (2026-10-13) — S2.4-proper landed: the process-Map cache below
// collapses onto the persistent capability store (capability-store.ts).
// Read order: in-memory Map → capability store → live /api/show probe;
// a successful probe writes through to BOTH. Cross-process persistence
// means a fresh process for an already-probed model hits the store, not
// the network. A duck-typed CalibrationStore can be injected via
// `setCapabilityStore()` to replace the default JSON-file store.
//
// Why this lives in `providers/local.ts`-adjacent: the probe is
// inherently provider-specific (Ollama exposes /api/show; cloud
// providers don't have an equivalent). Future probes for Anthropic
// (capability discovery API) etc. live next to their providers.

import type { Capability, TokenizerFamily } from "../capability.js";
import { CURRENT_PROBE_VERSION } from "../capability.js";
import { getCapabilityStore } from "../capability-store.js";
import { providerFetch } from "./proxy-fetch.js";
import { registerMissingModel } from "../capability-resolver.js";
import {
  checkDigest,
  fetchOllamaDigest,
  registerLiveDigest,
  reportModelDigestStale,
} from "../model-digest.js";
import {
  fetchLoadedContextLength,
  loadedRunnerCanRaise,
  parseModelfileNumCtx,
  resolveOllamaRecommendedNumCtx,
} from "./ollama-context-window.js";

// ─── Module-scope cache (in-memory layer over the persistent store) ─────────

/**
 * One probe per (model, baseUrl) per process. Subsequent requests for the
 * same model reuse the cached Capability — no re-probing, no store read.
 *
 * The persistent layer beneath this Map is the capability store
 * (capability-store.ts) — the deferred S2.4 CalibrationStore write-through
 * landed there in Wave 2a.
 */
const probeCache = new Map<string, Capability>();

function probeKey(baseUrl: string, model: string): string {
  return `${baseUrl}::${model}`;
}

// ─── /api/show field parsing ────────────────────────────────────────────────

/**
 * Parse Ollama's `details.parameter_size` ("1.7B", "8.0B", "120B") into a
 * parameter count in billions. Returns undefined for anything unparseable
 * ("unknown", missing, quantization-suffixed strings) so downstream claims
 * can distinguish "measured small" from "not measured".
 */
export function parseParameterSizeBillions(sizeStr: string | undefined): number | undefined {
  if (!sizeStr) return undefined;
  const m = sizeStr.trim().match(/^([\d.]+)B$/i);
  if (!m) return undefined;
  const billions = Number(m[1]);
  return Number.isFinite(billions) && billions > 0 ? billions : undefined;
}

/**
 * Smallest measured parameter count (in billions) that makes a probed Ollama
 * model "mid" tier instead of "local". Owner decision 2026-12-05: under 7B
 * is "local", 7B and up is "mid", unmeasured size stays "local". No "large"
 * bucket for local models until a cross-tier A/B supports one. The rule
 * adapts by measured size class, never by model id or family.
 */
export const OLLAMA_MID_TIER_MIN_PARAMETER_BILLIONS = 7;

/**
 * Derive a probed model's tier from Ollama's `details.parameter_size`.
 * The tier is load-bearing: downstream it selects the context profile
 * (reasoning's profile resolver maps a probe row's tier to
 * CONTEXT_PROFILES[tier]) and the tier prompt adapter. Before 2026-12-05
 * every probed model got "local", so a 56B model ran on the small-model
 * context profile (D-2026-07-30-H assumed capable local models resolve
 * to "mid").
 */
export function tierFromParameterSize(sizeStr: string | undefined): Capability["tier"] {
  const billions = parseParameterSizeBillions(sizeStr);
  if (billions === undefined) return "local";
  return billions >= OLLAMA_MID_TIER_MIN_PARAMETER_BILLIONS ? "mid" : "local";
}

/**
 * Markers that a Go/Jinja chat template renders tool calls. Detection is
 * deliberately generous (any tool-call construct in the template text):
 * this field answers "does the template have a path that emits tool
 * tokens", which is what the model's ACTUAL tool-calling ability hinges
 * on for local models whose `capabilities` array is known to lie
 * (cogito/qwen3 family: advertise tools, template drops them).
 */
const TOOL_TEMPLATE_MARKERS: readonly string[] = [
  "tool_call",
  ".toolcalls",
  ".tool_calls",
  "function_call",
  ".functioncall",
  "function.name",
  '"tool"',
  "'tool'",
];

/**
 * Minimum template length that makes the scan meaningful. GH #243 audit:
 * plugin-defined models (e.g. gemma4:e4b) return a ~13-char passthrough stub
 * from /api/show because the real template lives in Ollama's Go code —
 * scanning it measures NOTHING. Sub-threshold templates are reported
 * UNMEASURED (undefined) instead of a stranding `false`.
 */
const MIN_SCANNABLE_TEMPLATE_CHARS = 64

/**
 * Tri-state chat-template tool-emission detection from /api/show's
 * `template` string.
 *
 *   true       — template references tool-call constructs (has an emission path)
 *   false      — template measured (scannable length) and contains NO tool constructs
 *   undefined  — not scannable: missing/empty, or a plugin-model stub below
 *                MIN_SCANNABLE_TEMPLATE_CHARS (older Ollama, plugin models)
 */
export function detectToolTemplateEmission(
  template: string | undefined,
): boolean | undefined {
  if (template === undefined) return undefined;
  const trimmed = template.trim();
  if (trimmed.length === 0 || trimmed.length < MIN_SCANNABLE_TEMPLATE_CHARS) return undefined;
  const lower = template.toLowerCase();
  return TOOL_TEMPLATE_MARKERS.some((marker) => lower.includes(marker));
}

// ─── /api/show response → Capability ─────────────────────────────────────────

/**
 * GGUF family → Capability tokenizerFamily bucket. Measured dense-regime
 * factors are keyed on the enum; the registry convention already labels qwen
 * entries "llama" in STATIC_CAPABILITIES, and qwen BPE vocabularies measured
 * with llama-family scatter (1.03–1.16 live). Before this, the probe returned
 * "unknown" for every qwen model — leaving the W2c factors unreachable for
 * exactly the local models whose num_ctx overflowed.
 */
export function tokenizerFamilyFromGgufFamily(
  family: string | undefined,
): TokenizerFamily {
  if (!family) return "unknown";
  const lower = family.toLowerCase();
  if (lower === "llama" || lower.startsWith("qwen")) return "llama";
  return "unknown";
}

/**
 * Translate Ollama's /api/show response into a Capability descriptor.
 *
 * Key extractions:
 *   - context_length: looked up via the `<family>.context_length` key in
 *     model_info. Falls back to 8192 if missing — every modern Ollama model
 *     exposes this, so missing means an unusual/older model.
 *   - capabilities: Ollama returns ["completion", "vision", "tools", "thinking"]
 *     as flat strings. We map them to our boolean fields.
 *   - parameter_size: captured into `parameterSizeBillions` and drives tier
 *     classification.
 *   - template: scanned for tool-call tokens → `toolTemplateEmitsTokens`
 *     (Wave 2a — the raw-material signal behind the derived
 *     supportsToolCalling claim; see providers/local.ts).
 *
 * Pure / no I/O. Caller does the fetch.
 */
interface ShowResponse {
  capabilities?: readonly string[];
  details?: { family?: string; parameter_size?: string };
  model_info?: Record<string, unknown>;
  parameters?: string;
  template?: string;
  digest?: string;
}

/** Native window from model_info `<arch>.context_length`; 8192 when absent (older models). */
function nativeContextLength(show: ShowResponse): number {
  // Family-prefixed key, e.g. "gemma4.context_length", "qwen3.context_length".
  const ctxKey = show.model_info
    ? Object.keys(show.model_info).find((k) => k.endsWith(".context_length"))
    : undefined;
  const v = ctxKey ? show.model_info?.[ctxKey] : undefined;
  return typeof v === "number" && v > 0 ? v : 8192;
}

function showResponseToCapability(
  model: string,
  show: ShowResponse,
  digest?: string,
  loadedContextLength?: number,
): Capability {
  const caps = new Set(show.capabilities ?? []);
  const contextLength = nativeContextLength(show);

  // Working window from measured server facts (Modelfile num_ctx, a loaded
  // runner's context_length); min(native, 32768) only when none is measured.
  // See ollama-context-window.ts for the rule and what Ollama exposes.
  const { numCtx: recommendedNumCtx } = resolveOllamaRecommendedNumCtx({
    nativeContextLength: contextLength,
    modelfileNumCtx: parseModelfileNumCtx(show.parameters),
    ...(loadedContextLength !== undefined ? { loadedContextLength } : {}),
  });

  return {
    provider: "ollama",
    model,
    tier: tierFromParameterSize(show.details?.parameter_size),
    maxContextTokens: contextLength,
    recommendedNumCtx,
    maxOutputTokens: Math.min(caps.has("thinking") ? 8192 : 4096, Math.floor(contextLength / 4)),
    tokenizerFamily: tokenizerFamilyFromGgufFamily(show.details?.family),
    supportsPromptCaching: false,
    supportsVision: caps.has("vision"),
    supportsAudioIn: caps.has("audio"),
    supportsThinkingMode: caps.has("thinking"),
    supportsStreamingToolCalls: caps.has("tools"),
    toolCallDialect: caps.has("tools") ? "native-fc" : "none",
    parameterSizeBillions: parseParameterSizeBillions(show.details?.parameter_size),
    toolTemplateEmitsTokens: detectToolTemplateEmission(show.template),
    // Producer stamp: persisted rows are trusted for routing only while
    // this matches CURRENT_PROBE_VERSION (capability-store staleness gate).
    probeVersion: CURRENT_PROBE_VERSION,
    ...(digest !== undefined ? { digest } : {}),
    source: "probe",
  };
}

// ─── Public probe ────────────────────────────────────────────────────────────

/**
 * Probe an Ollama-served model's capabilities via /api/show.
 *
 *   - Read order: in-process Map → capability store (cross-process,
 *     persistent — the S2.4 write-through) → live probe. A store hit is
 *     promoted into the Map so repeats are free.
 *   - Returns null on any failure (network error, 404 model-not-pulled,
 *     malformed response). Callers fall back to the static table or the
 *     conservative fallback.
 *   - 5s timeout — local Ollama responds in <100ms typically; anything
 *     slower means trouble we don't want to wait on.
 */
export async function probeOllamaCapability(
  model: string,
  baseUrl: string,
  apiKey?: string,
): Promise<Capability | null> {
  const key = probeKey(baseUrl, model);
  const cached = probeCache.get(key);
  if (cached) return cached;

  // Store-first for cross-process persistence: a prior run's probe result
  // (or an injected CalibrationStore row) serves without touching network.
  // Rows are endpoint-scoped (W2a review fix 2) — the same tag on two
  // servers never cross-serves; baseUrl-less legacy rows are a miss and
  // self-heal on the next successful probe.
  const store = getCapabilityStore();
  const fromStore = store.loadCapability("ollama", model, baseUrl);
  if (fromStore) {
    // Digest gate: a row measured against other weights (re-pulled tag) is
    // stale — fall through to a live re-probe whose write-through overwrites
    // it. Rows without a digest, or an unreachable live digest, keep the
    // prior behavior.
    if (fromStore.digest === undefined) {
      probeCache.set(key, fromStore);
      return fromStore;
    }
    const liveDigest = await fetchOllamaDigest(model, baseUrl, apiKey);
    const verdict = checkDigest(fromStore.digest, liveDigest);
    if (verdict.status !== "stale") {
      if (liveDigest !== undefined) registerLiveDigest("ollama", model, liveDigest);
      probeCache.set(key, fromStore);
      return fromStore;
    }
    reportModelDigestStale({
      kind: "capability",
      provider: "ollama",
      model,
      recordedDigest: fromStore.digest,
      liveDigest: liveDigest ?? "",
      action: "recalibrate",
    });
  }

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await providerFetch(`${baseUrl}/api/show`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ name: model }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    // 404 = the server answered and does not have this model (not pulled).
    // The provider's "Run: ollama pull <model>" error is the remedy, so the
    // capability fallback warning stays silent for it.
    if (res.status === 404) registerMissingModel("ollama", model);
    if (!res.ok) return null;
    const data = (await res.json()) as ShowResponse;
    const liveDigest =
      typeof data.digest === "string" && data.digest.length > 0
        ? data.digest
        : await fetchOllamaDigest(model, baseUrl, apiKey);
    if (liveDigest !== undefined) registerLiveDigest("ollama", model, liveDigest);
    // /api/ps only when a loaded runner could raise the window.
    const loadedCtx = loadedRunnerCanRaise({
      nativeContextLength: nativeContextLength(data),
      modelfileNumCtx: parseModelfileNumCtx(data.parameters),
    })
      ? await fetchLoadedContextLength(model, baseUrl, apiKey)
      : undefined;
    const cap = showResponseToCapability(model, data, liveDigest, loadedCtx);
    probeCache.set(key, cap);
    // S2.4 write-through — persist per model + endpoint so future processes
    // skip the probe.
    store.saveCapability(cap, baseUrl);
    return cap;
  } catch {
    return null;
  }
}

/**
 * Test seam — wipes the module-scope cache. Tests that exercise the
 * probe path explicitly need this so a prior test's cached entry doesn't
 * leak into the next test.
 */
export function _resetProbeCacheForTesting(): void {
  probeCache.clear();
}

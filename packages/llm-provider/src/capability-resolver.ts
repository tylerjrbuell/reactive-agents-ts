// packages/llm-provider/src/capability-resolver.ts
//
// Phase 1 Sprint 1 S1.3 — Capability resolver.
// Spec: docs/spec/docs/15-design-north-star.md §3.
//
// Three-tier resolution at builder-time. The resolved Capability flows into
// `createRuntime(config, capability)` (S1.4) and from there into provider
// adapters that consume capability fields (e.g. Ollama uses
// `recommendedNumCtx` to set `options.num_ctx`).
//
//   1. Cached probe — `cache.loadCapability(provider, model)` if present.
//      Caches are populated externally (probe a model on first use, write
//      through with `source: "probe"`). The resolver only READS the cache;
//      probing logic lives in builder/runtime code that owns the LLM call.
//
//   2. Static table — `STATIC_CAPABILITIES[<provider>/<model>]`. Built-in
//      defaults for known models. Source: provider docs as of 2026-04.
//
//   2.5 Provider-reported metadata - fields a provider stated in its live model
//      listing (context window, output limit, ...), written through by model
//      discovery (see capability-reported.ts). `source: "inferred"`. Only fires
//      when a context window was reported; no id-regex guessing.
//
//   2.75 Gemini family rule - an unlisted Gemini text-model id borrows the
//      nearest static row of its variant (capability-gemini-family.ts).
//      `source: "inferred"`.
//
//   3. Fallback — `fallbackCapability(provider, model)`. Conservative
//      values that won't crash any modern provider. Emits the optional
//      `onProbeFailed` callback so callers can surface a
//      `CapabilityProbeFailed` event in their observability layer.
//
// Architecture note: the resolver does NOT depend on
// `@reactive-agents/reactive-intelligence` (where CalibrationStore lives) —
// it accepts a duck-typed `CapabilityCache` interface that CalibrationStore
// satisfies structurally. This avoids a circular package dep.

import {
  STATIC_CAPABILITIES,
  fallbackCapability,
  isOpenAIMaxCompletionFamily,
  type Capability,
} from "./capability.js";
import { chatToolsRequireNoReasoning, chatToolsRequireResponses } from "./capability-chat-tools.js";
import { capabilityFromReported, reportedModelMetadataFor } from "./capability-reported.js";
import { geminiFamilyCapability, isGemmaId } from "./capability-gemini-family.js";
import { openaiGpt6VariantCapability } from "./capability-hosted.js";
import { resolveOllamaEndpoint } from "./ollama-endpoint.js";
import { applyUserNumCtx } from "./user-capability.js";

/**
 * One-shot tracker so the fallback warning fires at most once per
 * (provider, model) pair per process. Repeated agent runs in a long-lived
 * process don't spam the console; the user sees the message once and
 * either ignores it or fixes their config.
 */
const warnedFallbacks = new Set<string>();

/**
 * Process-wide registry of capabilities resolved by a live probe (e.g. the
 * Ollama `/api/show` probe in `providers/local.ts`). The probe is async and
 * provider-specific, so it can't run inside the synchronous `resolveCapability`.
 * Instead the probe writes through here once it succeeds, and every subsequent
 * synchronous `resolveCapability(provider, model)` — including the cache-less
 * calls in the execution engine that compute the ContextPressure denominator and
 * the context budget — picks up the real numCtx instead of the 2048 fallback.
 *
 * Keyed by `provider/model`: a model's context window is intrinsic to the model,
 * independent of which base URL served it. Without this, the value the actual
 * LLM call used (probed) and the value the rest of the engine saw (fallback)
 * silently disagreed.
 */
const probedRegistry = new Map<string, Capability>();

/**
 * Write through a probed capability so synchronous resolvers can read it.
 * Called by provider probe code after a successful live probe.
 */
export function registerProbedCapability(cap: Capability): void {
  probedRegistry.set(`${cap.provider}/${cap.model}`, cap);
}

/**
 * Register the context window the caller declared, process-wide, unless
 * something better is already known (see {@link applyUserNumCtx}).
 *
 * @deprecated Process-global: the row is shared by every agent and run in the
 * process that uses the same (provider, model), so one agent's `numCtx`
 * changes another agent's window, and the first declared value wins for good.
 * Pass the window per call instead:
 * `resolveCapability(provider, model, { userNumCtx })`.
 */
export function registerUserSuppliedCapability(
  provider: string,
  model: string,
  numCtx: number,
): void {
  const cap = resolveCapability(provider, model, { userNumCtx: numCtx });
  if (cap.source === "user") registerProbedCapability(cap);
}

/**
 * Models the provider said it does not serve (e.g. Ollama `/api/show` answered
 * 404: the model is not pulled). For these the provider's own not-found error
 * ("Run: ollama pull <model>") is the one actionable line, so the capability
 * fallback warning stays silent instead of printing advice in front of it.
 */
const missingModels = new Set<string>();

/**
 * Record that the provider reported `model` as not present (probe code calls
 * this on a definite not-found answer, never on a network failure). Silences
 * the capability fallback warning for that (provider, model) pair.
 */
export function registerMissingModel(provider: string, model: string): void {
  missingModels.add(`${provider}/${model}`);
}

/** Test seam — clears the probed-capability and missing-model registries between tests. */
export function _resetProbedRegistryForTesting(): void {
  probedRegistry.clear();
  missingModels.clear();
}

/** Contributor detail is shown only with REACTIVE_AGENTS_DEBUG=1 (or "true"). */
function contributorDebugOn(): boolean {
  const flag = process.env.REACTIVE_AGENTS_DEBUG;
  return flag === "1" || flag === "true";
}

/**
 * Build the user-facing fallback warning. Exported for tests only; the text
 * says what the user can do. The static-table hint is contributor advice and
 * appears only under REACTIVE_AGENTS_DEBUG.
 */
export function formatCapabilityFallbackWarning(provider: string, model: string): string {
  const fb = fallbackCapability(provider, model);
  const what =
    fb.provisional === true
      ? `using a provisional ${fb.recommendedNumCtx}-token context window until ` +
        `the provider states the real limit.`
      : `using conservative defaults (${fb.recommendedNumCtx}-token context window). ` +
        `A small window can make models fail to call tools.`;
  const endpointHint =
    provider === "ollama"
      ? ` Could not read this model's limits from Ollama at "${resolveOllamaEndpoint()}" ` +
        `(set OLLAMA_HOST if that is the wrong server).`
      : "";
  const contributorHint = contributorDebugOn()
    ? ` [debug] Fallback tier fired; to ship a built-in row, add "${provider}/${model}" to ` +
      `STATIC_CAPABILITIES in @reactive-agents/llm-provider/capability.ts, or call ` +
      `registerProbedCapability({...}) at startup.`
    : "";
  return (
    `[reactive-agents] No capability data for ${provider}/${model}: ${what}${endpointHint} ` +
    `To set the window yourself, pass { numCtx } on .withModel().${contributorHint}`
  );
}

function warnFallbackOnce(provider: string, model: string): void {
  const key = `${provider}/${model}`;
  if (missingModels.has(key)) return;
  if (warnedFallbacks.has(key)) return;
  warnedFallbacks.add(key);
  // eslint-disable-next-line no-console
  console.warn(formatCapabilityFallbackWarning(provider, model));
}

/**
 * Minimal contract a Capability cache must satisfy. Implemented structurally
 * by `CalibrationStore` in `@reactive-agents/reactive-intelligence` —
 * declared here so `llm-provider` doesn't import from RI (would be a
 * circular package dependency).
 *
 * The resolver only ever calls `loadCapability`. `saveCapability` is on the
 * interface so callers (builder/probe code) can write through using the
 * same cache reference.
 *
 * `endpoint` (W2a review fix 2, 2026-10-13): optional server-identity scope.
 * Probe code folds the live baseUrl into the row key so two servers serving
 * the same tag with different quantizations can never cross-serve rows.
 * Two-arg implementations (e.g. CalibrationStore, whose schema has no
 * endpoint column) remain structurally assignable — they simply ignore the
 * scope, preserving their existing (provider, model) semantics.
 */
export interface CapabilityCache {
  readonly loadCapability: (
    provider: string,
    model: string,
    endpoint?: string,
  ) => Capability | null;
  readonly saveCapability: (cap: Capability, endpoint?: string) => void;
}

/**
 * Optional knobs for the resolver. All fields are optional; calling
 * `resolveCapability(provider, model)` with nothing else returns the
 * static-table entry or the fallback.
 */
export interface ResolveCapabilityOptions {
  /**
   * Cache for previously-probed capabilities. Pass a `CalibrationStore` here
   * once the framework boots its reactive-intelligence layer; the resolver
   * checks this first before falling through to the static table.
   */
  readonly cache?: CapabilityCache;

  /**
   * Called when the resolver hits the fallback path (no cache hit, no
   * static-table entry). Wire this to your event bus to publish a
   * `CapabilityProbeFailed` event for telemetry. The resolver itself
   * has no dependency on EventBus to keep the package surface minimal.
   */
  readonly onProbeFailed?: (args: { provider: string; model: string }) => void;

  /**
   * Context window the caller declared for THIS agent or run, e.g.
   * `.withModel({ numCtx })`. Lifts a `fallback` or `inferred` row to a
   * `source: "user"` row with this window; a probe, cache, static-table or
   * registered user row wins. Applies to this call only, so another agent on
   * the same model id without a window still resolves the default.
   */
  readonly userNumCtx?: number;
}

/**
 * Resolve the Capability for a (provider, model) pair using the three-tier
 * lookup. Pure / synchronous — caches are SQLite-backed which Bun handles
 * synchronously.
 *
 * The resolver does NOT write to the cache. `source: "probe"` entries
 * arrive there via the builder's probe-on-first-use path (S1.4).
 *
 * @param provider — provider identifier (matches `withProvider()` argument)
 * @param model — exact model identifier as it appears in API requests
 * @param opts — optional cache + onProbeFailed callback
 * @returns Capability with `source` reflecting which tier resolved it
 */
export function resolveCapability(
  provider: string,
  model: string,
  opts: ResolveCapabilityOptions = {},
): Capability {
  // Caller-declared window (per call, never stored) after the tiers.
  const cap = applyUserNumCtx(resolveCapabilityTiers(provider, model, opts), opts.userNumCtx);
  // Family rules applied across every tier (cache/probe/table/fallback).
  const withMaxCompletion =
    provider === "openai" &&
    isOpenAIMaxCompletionFamily(model) &&
    cap.requiresMaxCompletionTokens !== true
      ? { ...cap, requiresMaxCompletionTokens: true }
      : cap;
  return withGemmaThinkingRule(provider, model, withChatToolRules(provider, model, withMaxCompletion));
}

/**
 * Gemma ids on the Gemini API reject `thinkingConfig` (see `gemmaCapability`),
 * so `supportsThinkingMode` is false on every tier, including provider-reported
 * metadata (the listing says `thinking: true`). A user-declared row is kept.
 */
function withGemmaThinkingRule(provider: string, model: string, cap: Capability): Capability {
  if (provider !== "gemini" || !isGemmaId(model)) return cap;
  if (cap.source === "user" || !cap.supportsThinkingMode) return cap;
  return { ...cap, supportsThinkingMode: false };
}

/**
 * Apply the documented Chat Completions tool rules (named-model tables in
 * capability.ts) to OpenAI ids, bare or `openai/`-routed through LiteLLM.
 * Other LiteLLM vendors are not touched: their deployment names are arbitrary.
 */
function withChatToolRules(provider: string, model: string, cap: Capability): Capability {
  const isOpenAIId =
    provider === "openai" || (provider === "litellm" && model.toLowerCase().startsWith("openai/"));
  if (!isOpenAIId) return cap;
  const noReasoning = chatToolsRequireNoReasoning(model);
  const responsesOnly = chatToolsRequireResponses(model);
  if (!noReasoning && !responsesOnly) return cap;
  return {
    ...cap,
    ...(noReasoning ? { chatToolsRequireNoReasoning: true } : {}),
    ...(responsesOnly ? { chatToolsRequireResponses: true } : {}),
  };
}

const BEDROCK_REGION_PREFIX = /^(?:us-gov|us|eu|ap|apac|global|in|jp|au|ca)\./i;

/**
 * Resolve Bedrock cross-region / vendor-prefixed Anthropic ids (e.g.
 * `us.anthropic.claude-sonnet-4-6`, `eu.anthropic.claude-haiku-4-5-20251001-v1:0`)
 * against `STATIC_CAPABILITIES` (which spreads `ANTHROPIC_STATIC_CAPABILITIES`).
 */
function resolveBedrockAnthropicAlias(provider: string, model: string): Capability | undefined {
  if (provider !== "bedrock") return undefined;
  const bare = model.replace(BEDROCK_REGION_PREFIX, "");
  if (!bare.toLowerCase().startsWith("anthropic.")) return undefined;
  const stripped = bare
    .slice("anthropic.".length)
    .replace(/-v\d+(?::\d+)?$/i, "")
    .replace("@", "-");
  const matched =
    STATIC_CAPABILITIES[`anthropic/${stripped}`] ??
    STATIC_CAPABILITIES[`anthropic/${stripped.replace(/-\d{8}$/, "")}`];
  if (matched === undefined) return undefined;
  return { ...matched, provider, model };
}

function resolveCapabilityTiers(
  provider: string,
  model: string,
  opts: ResolveCapabilityOptions,
): Capability {
  // Tier 0 — explicit cache (e.g. a CalibrationStore passed by the caller).
  if (opts.cache) {
    const cached = opts.cache.loadCapability(provider, model);
    if (cached !== null) return cached;
  }

  // Tier 1 — process-wide probed registry. Populated by provider probe code
  // (write-through) so cache-less callers still see the real, live-probed numCtx.
  const probed = probedRegistry.get(`${provider}/${model}`);
  if (probed !== undefined) return probed;

  // Tier 2 — static table (including Bedrock cross-region Anthropic aliases)
  const key = `${provider}/${model}`;
  const fromTable = STATIC_CAPABILITIES[key] ?? resolveBedrockAnthropicAlias(provider, model);
  if (fromTable !== undefined) return fromTable;

  // Tier 2.5 - provider-reported metadata (already fetched by model
  // discovery; no I/O here). Sits BELOW probe, cache, static and user rows.
  const reported = reportedModelMetadataFor(provider, model);
  if (reported !== undefined) {
    const fromReported = capabilityFromReported(provider, model, reported);
    if (fromReported !== null) return fromReported;
  }

  // Tier 2.75 - family rules: unlisted Gemini text-model ids and dated/suffixed
  // OpenAI GPT-6 variants borrow their nearest static row (`source: "inferred"`).
  if (provider === "gemini") {
    const fromFamily = geminiFamilyCapability(model);
    if (fromFamily !== undefined) return fromFamily;
  }
  if (provider === "openai") {
    const fromGpt6Variant = openaiGpt6VariantCapability(model);
    if (fromGpt6Variant !== undefined) return fromGpt6Variant;
  }

  // Tier 3 — conservative fallback. Fires the user-supplied onProbeFailed
  // for telemetry. The console warning is NOT emitted here because callers
  // (e.g. local.ts) typically attempt a runtime probe AFTER this fallback
  // and only need the warning when probe ALSO fails. They invoke
  // `warnFallbackOnce` directly when truly using the fallback.
  if (opts.onProbeFailed) {
    opts.onProbeFailed({ provider, model });
  }
  return fallbackCapability(provider, model);
}

/**
 * Public version of the one-shot fallback warning so callers that probe
 * after `resolveCapability` returns the fallback can emit the warning only
 * when their probe ALSO fails. This prevents the warning from misleading
 * users when the dynamic probe ultimately succeeds.
 */
export function warnCapabilityFallback(provider: string, model: string): void {
  warnFallbackOnce(provider, model);
}

/**
 * Trace-ready summary of how a Capability was resolved. Additive: a consumer
 * (runtime/reasoning) can emit it as a `capability-resolved` event so a run
 * records which tier supplied the numbers it ran with.
 */
export interface CapabilityResolution {
  readonly provider: string;
  readonly model: string;
  /** Resolution tier: probe | static-table | inferred | user | fallback. */
  readonly source: Capability["source"];
  readonly tier: Capability["tier"];
  readonly recommendedNumCtx: number;
  readonly supportsThinkingMode: boolean;
  /**
   * Present and `true` only when the numbers are the provisional hosted guess
   * for an unknown hosted model (see capability-provisional.ts), not a stated
   * limit. Omitted otherwise, so the summary's key set is unchanged for every
   * other row.
   */
  readonly provisional?: true;
}

/**
 * Project a resolved {@link Capability} onto its trace-relevant fields.
 *
 * @param cap - the result of {@link resolveCapability}
 */
export function describeCapabilityResolution(cap: Capability): CapabilityResolution {
  return {
    provider: cap.provider,
    model: cap.model,
    source: cap.source,
    tier: cap.tier,
    recommendedNumCtx: cap.recommendedNumCtx,
    supportsThinkingMode: cap.supportsThinkingMode,
    ...(cap.provisional === true ? { provisional: true as const } : {}),
  };
}

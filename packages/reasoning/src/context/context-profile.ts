// File: src/context/context-profile.ts
import { Schema } from "effect";
import { ModelTierSchema, resolveCapability, type ModelTier as CapabilityModelTier } from "@reactive-agents/llm-provider";

// ─── Model Tier ───
//
// Phase 1 Sprint 2 S2.2 — G-2 structurally closed.
// ModelTier is now re-exported from @reactive-agents/llm-provider (where
// it's defined as `Capability.tier`'s literal union). Before S2.2 this file
// declared its own `Schema.Literal(...)` with the same 4 literals — equal
// by value but a separate Schema AST node, which made it possible for the
// two definitions to drift independently. Re-exporting forces them to
// stay identical by construction.
//
// Test pin: packages/reasoning/tests/context/tier-source-of-truth.test.ts
// Gate scenario: cf-NN-tier-derived-from-capability

export const ModelTier = ModelTierSchema;
export type ModelTier = CapabilityModelTier;

// ─── Context Profile ───

export const ContextProfileSchema = Schema.Struct({
  tier: ModelTier,
  /**
   * Tier default for max characters per compressed tool result. Used as the
   * fallback for `KernelInput.resultCompression.budget` (the per-input override).
   * Resolution order: input.resultCompression.budget → profile.toolResultMaxChars
   * → hard-coded 800. See runner.ts:509 + tool-execution.ts:571.
   */
  toolResultMaxChars: Schema.Number,
  /**
   * Tier default for preview-item count in compressed tool results. Fallback for
   * `KernelInput.resultCompression.previewItems` (per-input override). Resolution
   * order mirrors `toolResultMaxChars`.
   */
  toolResultPreviewItems: Schema.Number,
  /**
   * Tool verbosity of the in-prompt tool reference (text-parse and the driver
   * listing). It does not size the wire `tools:` array: the tool schema
   * allocator picks each tool's presentation by need (since 2026-12-01).
   */
  toolSchemaDetail: Schema.Literal("names-only", "names-and-types", "full"),
  /** Maximum kernel iterations before failing. */
  maxIterations: Schema.optional(Schema.Number),
  /** LLM sampling temperature. */
  temperature: Schema.optional(Schema.Number),
  /** Maximum context window tokens for this tier. Used by pressure gates and message compaction. */
  maxTokens: Schema.optional(Schema.Number),
  /**
   * NO EFFECT (accepted for compatibility, slated for deprecation): nothing
   * reads this field today (debt D-2026-10-13-W2F-1), so setting it changes
   * no prompt. The text below describes the original Slice C design.
   *
   * S2.5 Slice C — opt-in production wiring for the curator's trust-aware
   * "Recent tool observations:" section. When > 0, the kernel asks
   * defaultContextCurator to append the last N observation steps (untrusted
   * wrapped in <tool_output>, trusted plain) to the system prompt.
   *
   * Default 0 across all tiers — preserves byte-identical Slice A/B behavior.
   * Agents enable per-run via profileOverrides: { recentObservationsLimit: 5 }.
   * Tier defaults stay at 0 deliberately — turning this on globally would
   * change every prompt's token budget, which is a per-agent decision, not
   * a per-tier one.
   */
  recentObservationsLimit: Schema.optional(Schema.Number),
  /**
   * B2 (2026-07-07) — true when the resolved model runs a thinking/reasoning
   * mode (capability.supportsThinkingMode). The kernel widens its per-turn
   * output budget for these models: thinking tokens count against num_predict,
   * so a flat tier cap starves the visible answer (empty-content max_tokens
   * turns → escalation thrash → timeout).
   */
  thinkingModel: Schema.optional(Schema.Boolean),
  /**
   * Tool-disclosure mode (spec 2026-12-01-tool-schema-allocator; expanded by
   * `fromDisclosureMode()` in harness-config.ts):
   *
   *   "auto"     — the tool schema allocator sizes the tools array within
   *                `toolSchemaBudget`: needed tools full, relevant tools
   *                compact while they fit, the rest as index lines.
   *   "full"     — every permitted tool at full schema, no budget.
   *   "discover" — no domain schemas until the model calls discover-tools;
   *                discovered tools then ship by the allocator's pinned rule.
   *   "index"    — deprecated alias of "auto".
   *
   * Each tier in `CONTEXT_PROFILES` sets one (`defaultToolDisclosureMode`):
   * "auto" on local and mid, "discover" on large and frontier, where "auto"
   * is opt-in (ablation gate OPT-IN, 2026-12-01, ledger entry 04f171eb).
   * Explicit `.withReasoning({ contextProfile: { toolDisclosureMode } })`
   * or a `profileOverrides` entry sets it for the run.
   */
  toolDisclosureMode: Schema.optional(Schema.Literal("full", "discover", "auto", "index")),
  /**
   * Tools-array budget in wire tokens per turn for disclosure "auto" (the
   * allocator's `B`). Unset ⇒ 4,000. `.withTools({ schemaBudget })` (the
   * harness `toolSchemaBudget`) wins over it.
   */
  toolSchemaBudget: Schema.optional(Schema.Number),
  /**
   * Cap on tool-index lines. Tools past the cap are counted, not listed.
   * Unset ⇒ every indexed tool gets a line.
   */
  toolIndexMaxEntries: Schema.optional(Schema.Number),
  /**
   * GH #241 — user-declared context window via `.withModel({ numCtx })`.
   * The provider wire honors it OVER the capability recommendation
   * (llm-provider local.ts `resolveOllamaNumCtx`: request → explicit →
   * recommended → default), so every reasoning-side ceiling derived from
   * `maxTokens` must go through {@link resolveEffectiveNumCtx} instead of
   * reading `maxTokens` directly. Absent ⇒ pre-#241 behavior, unchanged.
   */
  explicitNumCtx: Schema.optional(Schema.Number),
  /**
   * W2b (registry-first tiering, plan 2.1) — true when this profile's TIER
   * came from the provisional model-name regex because the Capability
   * registry (the single tier arbiter under design law #1) had NO row for
   * the model (not static-table, not probe, not user-supplied). Registry-hit
   * and explicit-caller profiles never carry the flag (undefined).
   *
   * Consumers: classification-matrix tests pin it now; Wave 3 driver routing
   * must treat a provisional tier as UNVERIFIED (it is a guess from the
   * model name, not a measured or curated fact). Set only by
   * `resolveProfileWithWindow` on its returned profile.
   */
  provisionalTier: Schema.optional(Schema.Boolean),
});
export type ContextProfile = typeof ContextProfileSchema.Type;

// ─── Default Profiles per Tier ───

export const CONTEXT_PROFILES: Record<ModelTier, ContextProfile> = {
  local: {
    tier: "local",
    // D-2026-07-30-H RESOLVED (Wave 2a, 2026-10-13): the 2026-05-28 bump to
    // 4000 made the LOCAL tier preserve MORE of an old tool result than MID
    // (1200) — an inverted ladder where a capable model saw less history
    // than a tiny one. The dispatched fix chose local ≤ mid, landing on
    // 1200. The filter-task concern that motivated 4000 ("all items visible")
    // is preserved where it actually bites: this tier's toolResultPreviewItems
    // stays at 8 (the one sanctioned local-above-mid budget — see the
    // ratchet test; capable models are resolved to `mid` by resolveProfile,
    // so what remains in `local` is small-window models that DO need tighter
    // char budgets, not wider ones). Try-fit pattern still compresses to
    // preview when total exceeds.
    toolResultMaxChars: 1200,
    toolResultPreviewItems: 8,
    toolSchemaDetail: "names-and-types",
    maxIterations: 10,
    temperature: 0.3,
    // Modern local models (gemma3+, llama3.x+, qwen2.5+) ship 32K-128K context
    // windows. The dynamic Ollama probe returns 32K+ for almost everything;
    // the 4096 default here forced pressure-narrowing-to-final-answer to fire
    // at ~3K tokens, panicking models on any non-trivial tool result. The
    // probe-resolved capability.recommendedNumCtx should override this when
    // wired (Sprint 1 S1.4 — see runner.ts profile resolution); 32K matches
    // the conservative probe ceiling so the pressure gate doesn't trip
    // prematurely even before that wiring lands.
    maxTokens: 32_768,
    // Disclosure default per tier: see `defaultToolDisclosureMode`.
    toolDisclosureMode: "auto",
  },
  mid: {
    tier: "mid",
    toolResultMaxChars: 1200,
    toolResultPreviewItems: 5,
    toolSchemaDetail: "full",
    maxIterations: 10,
    temperature: 0.5,
    maxTokens: 32_768,
    toolDisclosureMode: "auto",
  },
  large: {
    tier: "large",
    toolResultMaxChars: 800,
    toolResultPreviewItems: 5,
    toolSchemaDetail: "full",
    maxIterations: 10,
    temperature: 0.5,
    maxTokens: 32768,
    toolDisclosureMode: "discover",
  },
  frontier: {
    tier: "frontier",
    toolResultMaxChars: 600,
    toolResultPreviewItems: 3,
    toolSchemaDetail: "full",
    maxIterations: 12,
    temperature: 0.6,
    maxTokens: 128000,
    toolDisclosureMode: "discover",
  },
};

/**
 * The tool disclosure mode a run gets when nothing names one: its tier's
 * `CONTEXT_PROFILES[tier].toolDisclosureMode`. The tier table is the one owner
 * of this default; the runtime reads it through this function
 * (run-envelope-config.ts `disclosureFloor`).
 *
 * Owner decision 2026-12-01: `local` and `mid` default to `"auto"` (the tool
 * schema allocator, the measured replacement for their deleted `index` and
 * `hybrid` defaults: no regression and fewer tokens in the A/B,
 * wiki/Research/Harness-Reports/2026-12-01-tool-schema-allocator-ablation-rerun.md).
 * `large` and `frontier` keep `"discover"`: the ablation gate returned OPT-IN,
 * so `"auto"` stays an explicit choice there.
 *
 * `profile.toolDisclosureMode` wins when set. With no `profile.tier`, the tier
 * is the runner's own fallback (kernel/loop/runner.ts): `local` on Ollama,
 * else `mid`.
 */
export function defaultToolDisclosureMode(
  profile: Partial<Pick<ContextProfile, "tier" | "toolDisclosureMode">> | undefined,
  providerName?: string,
): NonNullable<ContextProfile["toolDisclosureMode"]> {
  if (profile?.toolDisclosureMode !== undefined) return profile.toolDisclosureMode;
  const tier: ModelTier = profile?.tier ?? (providerName === "ollama" ? "local" : "mid");
  return CONTEXT_PROFILES[tier].toolDisclosureMode ?? "discover";
}

/**
 * Merge partial overrides into a base profile.
 */
export const mergeProfile = (
  base: ContextProfile,
  overrides: Partial<ContextProfile>,
): ContextProfile => ({
  ...base,
  ...overrides,
  tier: overrides.tier ?? base.tier,
});

/**
 * S1.4 — Wire `capability.recommendedNumCtx` into `profile.maxTokens`.
 *
 * Resolution: the caller-supplied `contextProfile.maxTokens` always wins
 * (passed as `callerProvidedMaxTokens`). Otherwise, when both provider and
 * model are known, resolve the Capability and use its `recommendedNumCtx`
 * as the effective context window. With provider or model missing, the
 * profile is returned unchanged (tier default stands).
 *
 * Pure / synchronous — `resolveCapability` is a sync three-tier lookup
 * (cache → static table → conservative fallback 2048).
 *
 * `userNumCtx` is the window this agent declared (`.withModel({ numCtx })`),
 * applied to this resolve only: on a fallback/inferred model it becomes the
 * `recommendedNumCtx`, with no process-wide registry row.
 */
export function applyCapabilityMaxTokens(
  profile: ContextProfile,
  providerName: string | undefined,
  modelId: string | undefined,
  callerProvidedMaxTokens: number | undefined,
  userNumCtx?: number,
): ContextProfile {
  if (!providerName || !modelId) return profile;
  const cap = resolveCapability(providerName, modelId, { userNumCtx });
  // thinkingModel threads regardless of the maxTokens resolution — it is
  // orthogonal metadata the kernel needs for its per-turn output budget (B2).
  const withThinking = cap.supportsThinkingMode
    ? { ...profile, thinkingModel: true }
    : profile;
  if (callerProvidedMaxTokens !== undefined) return withThinking;
  return { ...withThinking, maxTokens: cap.recommendedNumCtx };
}

/**
 * GH #241 — the effective context ceiling the reasoning side enforces
 * against. Mirrors the Ollama wire precedence for the explicit rung
 * (`resolveOllamaNumCtx`: request → explicit → recommended → default):
 * a present, positive `explicitNumCtx` IS the window Ollama will enforce,
 * in BOTH directions — below `maxTokens` the guard must fire where the
 * recommendation would rest (else Ollama head-truncates while every gate
 * reads green); above `maxTokens` the guard must rest (else it over-fires
 * on a request the wire fits). Absent/invalid explicit ⇒ `maxTokens`,
 * i.e. byte-identical pre-#241 behavior.
 *
 * Pure / synchronous. Callers: think.ts head-truncation guard preflight
 * ceiling + demand-`num_ctx` bucket cap (both must agree with the wire).
 */
export function resolveEffectiveNumCtx(profile: ContextProfile): number | undefined {
  const explicit = profile.explicitNumCtx;
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) return explicit;
  return profile.maxTokens;
}

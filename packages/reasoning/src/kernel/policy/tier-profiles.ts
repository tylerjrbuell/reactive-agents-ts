// File: src/kernel/policy/tier-profiles.ts
//
// Step 4 canonical Tier Profiles & Context Economy table (09-UNIFIED-PROGRAM.md).
// Declarative per-tier descriptor derived from CONTEXT_PROFILES and
// DEFAULT_TOOL_SCHEMA_BUDGET; compiles harness posture exclusively through
// compileHarnessPlan / applyExplicitOverrides so kernel/policy/ stays the
// single policy home (scripts/check-policy-compiler.sh).

import {
  CONTEXT_PROFILES,
  defaultToolDisclosureMode,
  type ContextProfile,
  type ModelTier,
} from "../../context/context-profile.js";
import { DEFAULT_TOOL_SCHEMA_BUDGET } from "../../harness-config.js";
import { classifyTask } from "../capabilities/comprehend/task-classification.js";
import {
  applyExplicitOverrides,
  compileHarnessPlan,
  type HarnessPlan,
  type HarnessPlanInputs,
  type MemoryPosture,
  type PlanBudgetClass,
  type PlanOverrides,
  type PlanStrategy,
} from "./harness-plan.js";

/** Disclosure mode values allowed on a tier profile. */
export type TierToolDisclosureMode = NonNullable<ContextProfile["toolDisclosureMode"]>;

/**
 * Canonical declarative Step 4 descriptor for a single model capability tier.
 * All unmeasured BTpS target slots remain `null` until measured on the held-out
 * H3 suite (`computeBtps` returns `number | null`).
 */
export interface TierProfile {
  readonly tier: ModelTier;
  /** Default tool disclosure mode (mirrors `defaultToolDisclosureMode`). */
  readonly toolDisclosureMode: TierToolDisclosureMode;
  /** Default tools-array wire token budget for disclosure `"auto"`. */
  readonly toolSchemaBudget: number;
  /**
   * Fraction in `(0, 1]` of available input budget at which compaction triggers.
   * Default `1.0` matches `compactHistoryStage`'s current full-budget behavior
   * so promoting the knob into the profile table changes zero runtime defaults.
   */
  readonly compactionTriggerRatio: number;
  /** Tier default iteration ceiling (mirrors `CONTEXT_PROFILES[tier].maxIterations`). */
  readonly maxIterations: number;
  /** Tier default max chars per compressed tool result. */
  readonly toolResultMaxChars: number;
  /** Tier default preview-item count in compressed tool results. */
  readonly toolResultPreviewItems: number;
  /** Target billed tokens per solved task (BTpS); `null` when unmeasured. */
  readonly btpsTarget: number | null;
  /** ISO date when `btpsTarget` was measured on held-out H3; `null` when unmeasured. */
  readonly btpsMeasuredAt: string | null;
}

/**
 * Optional explicit overrides layered on top of a tier's declarative profile
 * and compiled `HarnessPlan`. Defined fields win; `undefined` fields retain
 * the tier/compiler default.
 */
export interface TierProfileOverrides {
  readonly toolDisclosureMode?: TierToolDisclosureMode;
  readonly toolSchemaBudget?: number;
  readonly compactionTriggerRatio?: number;
  readonly maxIterations?: number;
  readonly toolResultMaxChars?: number;
  readonly toolResultPreviewItems?: number;
  readonly strategy?: PlanStrategy;
  readonly horizonProfile?: "long";
  readonly budgetClass?: PlanBudgetClass;
  readonly toolSurface?: "focused" | "full";
  readonly memoryPosture?: MemoryPosture;
}

/** Optional run context forwarded directly to `compileHarnessPlan`. */
export type TierProfilePlanInputs = Partial<
  Pick<HarnessPlanInputs, "horizon" | "classification" | "calibration">
>;

/** Resolved context-economy portion of a `ResolvedTierProfile`. */
export interface ResolvedContextEconomy {
  readonly toolDisclosureMode: TierToolDisclosureMode;
  readonly toolSchemaBudget: number;
  readonly compactionTriggerRatio: number;
  readonly maxIterations: number;
  readonly toolResultMaxChars: number;
  readonly toolResultPreviewItems: number;
  readonly btpsTarget: number | null;
  readonly btpsMeasuredAt: string | null;
}

/** Combined Step 4 resolution: context-economy settings plus compiled `HarnessPlan`. */
export interface ResolvedTierProfile {
  readonly tier: ModelTier;
  /** True when the caller supplied an unknown tier and `DEFAULT_TIER_FALLBACK` was used. */
  readonly fallbackApplied: boolean;
  readonly contextEconomy: ResolvedContextEconomy;
  readonly harnessPlan: HarnessPlan;
}

/**
 * Deterministic fallback tier when a caller provides an unknown tier name.
 * Matches `defaultToolDisclosureMode`'s non-Ollama fallback (`"mid"`).
 */
export const DEFAULT_TIER_FALLBACK: ModelTier = "mid";

const buildTierProfile = (tier: ModelTier): TierProfile => {
  const ctx = CONTEXT_PROFILES[tier];
  return Object.freeze({
    tier,
    toolDisclosureMode: defaultToolDisclosureMode({ tier }),
    toolSchemaBudget: DEFAULT_TOOL_SCHEMA_BUDGET,
    compactionTriggerRatio: 1.0,
    maxIterations: ctx.maxIterations ?? 10,
    toolResultMaxChars: ctx.toolResultMaxChars,
    toolResultPreviewItems: ctx.toolResultPreviewItems,
    btpsTarget: null,
    btpsMeasuredAt: null,
  });
};

/**
 * Canonical Step 4 Tier Profile table keyed by `ModelTier`.
 * Reuses `CONTEXT_PROFILES` and `DEFAULT_TOOL_SCHEMA_BUDGET` as its single
 * source of truth; keeps all unmeasured BTpS target slots honestly `null`.
 */
export const TIER_PROFILES: Readonly<Record<ModelTier, TierProfile>> = Object.freeze({
  local: buildTierProfile("local"),
  mid: buildTierProfile("mid"),
  large: buildTierProfile("large"),
  frontier: buildTierProfile("frontier"),
});

/** Type guard verifying that `value` is one of the four canonical `ModelTier` literals. */
export function isModelTier(value: unknown): value is ModelTier {
  return (
    value === "local" ||
    value === "mid" ||
    value === "large" ||
    value === "frontier"
  );
}

const normalizeCompactionRatio = (value: number | undefined, fallback: number): number => {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(1.0, value);
};

/**
 * Pure resolver mapping `(tier, overrides?, planInputs?)` to a frozen
 * `ResolvedTierProfile` containing both context-economy settings and the
 * `compileHarnessPlan` result (with explicit overrides applied via
 * `applyExplicitOverrides`).
 *
 * Unknown tier strings fall back deterministically to `DEFAULT_TIER_FALLBACK`
 * (`"mid"`) with `fallbackApplied: true`.
 */
export function resolveTierProfile(
  tier: string | undefined,
  overrides?: TierProfileOverrides,
  planInputs?: TierProfilePlanInputs,
): ResolvedTierProfile {
  const known = isModelTier(tier);
  const resolvedTier: ModelTier = known ? tier : DEFAULT_TIER_FALLBACK;
  const base = TIER_PROFILES[resolvedTier];

  const contextEconomy: ResolvedContextEconomy = Object.freeze({
    toolDisclosureMode: overrides?.toolDisclosureMode ?? base.toolDisclosureMode,
    toolSchemaBudget: overrides?.toolSchemaBudget ?? base.toolSchemaBudget,
    compactionTriggerRatio: normalizeCompactionRatio(
      overrides?.compactionTriggerRatio,
      base.compactionTriggerRatio,
    ),
    maxIterations: overrides?.maxIterations ?? base.maxIterations,
    toolResultMaxChars: overrides?.toolResultMaxChars ?? base.toolResultMaxChars,
    toolResultPreviewItems:
      overrides?.toolResultPreviewItems ?? base.toolResultPreviewItems,
    btpsTarget: base.btpsTarget,
    btpsMeasuredAt: base.btpsMeasuredAt,
  });

  const compiled = compileHarnessPlan({
    capability: { tier: resolvedTier },
    ...(planInputs?.calibration ? { calibration: planInputs.calibration } : {}),
    horizon: planInputs?.horizon ?? "short",
    classification: planInputs?.classification ?? classifyTask(""),
  });

  const planOverrides: PlanOverrides = {
    ...(overrides?.strategy !== undefined ? { strategy: overrides.strategy } : {}),
    ...(overrides?.horizonProfile !== undefined
      ? { horizonProfile: overrides.horizonProfile }
      : {}),
    ...(overrides?.budgetClass !== undefined ? { budgetClass: overrides.budgetClass } : {}),
    ...(overrides?.maxIterations !== undefined ? { maxIterations: overrides.maxIterations } : {}),
    ...(overrides?.toolSurface !== undefined ? { toolSurface: overrides.toolSurface } : {}),
    ...(overrides?.memoryPosture !== undefined
      ? { memoryPosture: overrides.memoryPosture }
      : {}),
  };

  const harnessPlan = applyExplicitOverrides(compiled, planOverrides);

  return Object.freeze({
    tier: resolvedTier,
    fallbackApplied: !known,
    contextEconomy,
    harnessPlan,
  });
}

// File: src/kernel/policy/tier-profiles.test.ts
//
// Unit tests for Step 4 canonical Tier Profiles & Context Economy foundation.
// Pure functions — no Layer, no LLM, no fs.

import { describe, expect, it } from "bun:test";
import { CONTEXT_PROFILES, defaultToolDisclosureMode, type ModelTier } from "../../context/context-profile.js";
import { DEFAULT_TOOL_SCHEMA_BUDGET } from "../../harness-config.js";
import { classifyTask } from "../capabilities/comprehend/task-classification.js";
import { compileHarnessPlan } from "./harness-plan.js";
import {
  DEFAULT_TIER_FALLBACK,
  isModelTier,
  resolveTierProfile,
  TIER_PROFILES,
} from "./tier-profiles.js";

const ALL_TIERS: readonly ModelTier[] = ["local", "mid", "large", "frontier"];

describe("TIER_PROFILES", () => {
  it("defines one frozen declarative profile for every canonical ModelTier", () => {
    expect(Object.keys(TIER_PROFILES).sort()).toEqual([...ALL_TIERS].sort());
    for (const tier of ALL_TIERS) {
      const profile = TIER_PROFILES[tier];
      expect(Object.isFrozen(profile)).toBe(true);
      expect(profile.tier).toBe(tier);
      expect(profile.toolDisclosureMode).toBe(
        defaultToolDisclosureMode({ tier }),
      );
      expect(profile.toolSchemaBudget).toBe(DEFAULT_TOOL_SCHEMA_BUDGET);
      expect(profile.compactionTriggerRatio).toBe(0.85);
      expect(profile.maxIterations).toBe(CONTEXT_PROFILES[tier].maxIterations ?? 10);
      expect(profile.toolResultMaxChars).toBe(CONTEXT_PROFILES[tier].toolResultMaxChars);
      expect(profile.toolResultPreviewItems).toBe(CONTEXT_PROFILES[tier].toolResultPreviewItems);
    }
  });

  it("keeps unmeasured BTpS target slots honestly null across all tiers", () => {
    for (const tier of ALL_TIERS) {
      expect(TIER_PROFILES[tier].btpsTarget).toBeNull();
      expect(TIER_PROFILES[tier].btpsMeasuredAt).toBeNull();
    }
  });

  it("matches defaultToolDisclosureMode parity (local/mid auto, large/frontier discover)", () => {
    expect(TIER_PROFILES.local.toolDisclosureMode).toBe("auto");
    expect(TIER_PROFILES.mid.toolDisclosureMode).toBe("auto");
    expect(TIER_PROFILES.large.toolDisclosureMode).toBe("discover");
    expect(TIER_PROFILES.frontier.toolDisclosureMode).toBe("discover");
  });
});

describe("isModelTier", () => {
  it("accepts only the four canonical ModelTier values", () => {
    for (const tier of ALL_TIERS) {
      expect(isModelTier(tier)).toBe(true);
    }
    expect(isModelTier("unknown-tier")).toBe(false);
    expect(isModelTier("local-small")).toBe(false);
    expect(isModelTier("")).toBe(false);
    expect(isModelTier(undefined)).toBe(false);
    expect(isModelTier(null)).toBe(false);
    expect(isModelTier(42)).toBe(false);
  });
});

describe("resolveTierProfile", () => {
  it("resolves every canonical tier with parity against compileHarnessPlan defaults", () => {
    const classification = classifyTask("Summarize the given text.");
    for (const tier of ALL_TIERS) {
      const resolved = resolveTierProfile(tier, undefined, {
        horizon: "short",
        classification,
      });
      const expectedPlan = compileHarnessPlan({
        capability: { tier },
        horizon: "short",
        classification,
      });

      expect(resolved.tier).toBe(tier);
      expect(resolved.fallbackApplied).toBe(false);
      expect(resolved.harnessPlan).toEqual(expectedPlan);
      expect(resolved.contextEconomy.toolDisclosureMode).toBe(TIER_PROFILES[tier].toolDisclosureMode);
      expect(resolved.contextEconomy.toolSchemaBudget).toBe(TIER_PROFILES[tier].toolSchemaBudget);
      expect(resolved.contextEconomy.compactionTriggerRatio).toBe(TIER_PROFILES[tier].compactionTriggerRatio);
      expect(resolved.contextEconomy.maxIterations).toBe(TIER_PROFILES[tier].maxIterations);
      expect(resolved.contextEconomy.btpsTarget).toBeNull();
      expect(resolved.contextEconomy.btpsMeasuredAt).toBeNull();
      expect(Object.isFrozen(resolved)).toBe(true);
      expect(Object.isFrozen(resolved.contextEconomy)).toBe(true);
    }
  });

  it("uses deterministic fallback to DEFAULT_TIER_FALLBACK for unknown tiers", () => {
    const resolved = resolveTierProfile("non-existent-tier");
    expect(resolved.tier).toBe(DEFAULT_TIER_FALLBACK);
    expect(DEFAULT_TIER_FALLBACK).toBe("mid");
    expect(resolved.fallbackApplied).toBe(true);
    expect(resolved.contextEconomy.toolDisclosureMode).toBe(TIER_PROFILES.mid.toolDisclosureMode);
    expect(resolved.contextEconomy.maxIterations).toBe(TIER_PROFILES.mid.maxIterations);
    expect(resolved.contextEconomy.btpsTarget).toBeNull();
  });

  it("applies explicit context-economy and harness-plan overrides with precedence", () => {
    const classification = classifyTask("Analyze repository logs.");
    const resolved = resolveTierProfile(
      "frontier",
      {
        toolDisclosureMode: "auto",
        toolSchemaBudget: 2500,
        compactionTriggerRatio: 0.85,
        maxIterations: 18,
        toolResultMaxChars: 900,
        toolResultPreviewItems: 4,
        strategy: "plan-execute",
        horizonProfile: "long",
        budgetClass: "generous",
        toolSurface: "focused",
        memoryPosture: "read-write",
      },
      { horizon: "short", classification },
    );

    expect(resolved.tier).toBe("frontier");
    expect(resolved.fallbackApplied).toBe(false);
    expect(resolved.contextEconomy.toolDisclosureMode).toBe("auto");
    expect(resolved.contextEconomy.toolSchemaBudget).toBe(2500);
    expect(resolved.contextEconomy.compactionTriggerRatio).toBe(0.85);
    expect(resolved.contextEconomy.maxIterations).toBe(18);
    expect(resolved.contextEconomy.toolResultMaxChars).toBe(900);
    expect(resolved.contextEconomy.toolResultPreviewItems).toBe(4);
    expect(resolved.harnessPlan.strategy).toBe("plan-execute");
    expect(resolved.harnessPlan.guard.horizonProfile).toBe("long");
    expect(resolved.harnessPlan.budget.budgetClass).toBe("generous");
    expect(resolved.harnessPlan.budget.maxIterations).toBe(18);
    expect(resolved.harnessPlan.toolSurface).toBe("focused");
    expect(resolved.harnessPlan.memoryPosture).toBe("read-write");
  });

  it("leaves unspecified fields at the tier default when partial overrides are supplied", () => {
    const resolved = resolveTierProfile("local", { toolSchemaBudget: 1800 });
    expect(resolved.contextEconomy.toolSchemaBudget).toBe(1800);
    expect(resolved.contextEconomy.toolDisclosureMode).toBe("auto");
    expect(resolved.contextEconomy.compactionTriggerRatio).toBe(0.85);
    expect(resolved.contextEconomy.maxIterations).toBe(TIER_PROFILES.local.maxIterations);
    expect(resolved.contextEconomy.toolResultMaxChars).toBe(TIER_PROFILES.local.toolResultMaxChars);
    expect(resolved.contextEconomy.toolResultPreviewItems).toBe(TIER_PROFILES.local.toolResultPreviewItems);
    expect(resolved.contextEconomy.btpsTarget).toBeNull();
  });

  it("clamps compactionTriggerRatio strictly into (0, 1]", () => {
    expect(resolveTierProfile("mid", { compactionTriggerRatio: 1.5 }).contextEconomy.compactionTriggerRatio).toBe(1.0);
    expect(resolveTierProfile("mid", { compactionTriggerRatio: 0 }).contextEconomy.compactionTriggerRatio).toBe(0.85);
    expect(resolveTierProfile("mid", { compactionTriggerRatio: -0.2 }).contextEconomy.compactionTriggerRatio).toBe(0.85);
    expect(resolveTierProfile("mid", { compactionTriggerRatio: Number.NaN }).contextEconomy.compactionTriggerRatio).toBe(0.85);
    expect(resolveTierProfile("mid", { compactionTriggerRatio: 0.75 }).contextEconomy.compactionTriggerRatio).toBe(0.75);
  });

  it("forwards calibration and long horizon into compileHarnessPlan", () => {
    const classification = classifyTask("Build and verify a multi-file refactor.");
    const resolved = resolveTierProfile("local", undefined, {
      horizon: "long",
      classification,
      calibration: {
        modelId: "test-local",
        calibratedAt: "2026-12-20",
        probeVersion: 1,
        runsAveraged: 1,
        steeringCompliance: "hybrid",
        parallelCallCapability: "sequential-only",
        observationHandling: "hallucinate-risk",
        systemPromptAttention: "weak",
        optimalToolResultChars: 800,
        toolCallDialect: "none",
      },
    });
    const expected = compileHarnessPlan({
      capability: { tier: "local" },
      horizon: "long",
      classification,
      calibration: {
        modelId: "test-local",
        calibratedAt: "2026-12-20",
        probeVersion: 1,
        runsAveraged: 1,
        steeringCompliance: "hybrid",
        parallelCallCapability: "sequential-only",
        observationHandling: "hallucinate-risk",
        systemPromptAttention: "weak",
        optimalToolResultChars: 800,
        toolCallDialect: "none",
      },
    });
    expect(resolved.harnessPlan).toEqual(expected);
  });
});

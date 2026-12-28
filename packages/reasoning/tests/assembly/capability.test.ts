import { describe, it, expect } from "bun:test";
import { recencyBudgetCharsForWindow, resolveCapability } from "../../src/assembly/capability.js";

describe("resolveCapability — single source; budgets derived", () => {
  it("derives the recency budget from inputBudget (window - outputBudget) with 32K ceiling", () => {
    const cap = resolveCapability({ window: 15360, outputBudget: 2000, dialect: "native-fc", tier: "local" });
    expect(cap.recencyBudgetChars).toBe(Math.floor((15360 - 2000) * 0.25 * 4));
    expect(recencyBudgetCharsForWindow(32_768, 8000)).toBe(24_768);
    expect(recencyBudgetCharsForWindow(32_768, 1200)).toBe(31_568);
    const largeCap = resolveCapability({ window: 128_000, outputBudget: 4000, dialect: "native-fc", tier: "frontier" });
    expect(largeCap.recencyBudgetChars).toBe(32_000);
  });
  it("RA_RECENCY_BUDGET_CHARS overrides the derived recency budget (test knob)", () => {
    process.env.RA_RECENCY_BUDGET_CHARS = "2000";
    try {
      const cap = resolveCapability({ window: 32768, outputBudget: 2000, dialect: "native-fc", tier: "mid" });
      expect(cap.recencyBudgetChars).toBe(2000);
    } finally {
      delete process.env.RA_RECENCY_BUDGET_CHARS;
    }
  });
  it("toolResultPreserveBudget is tier-aware (mirrors CONTEXT_PROFILES.toolResultMaxChars)", () => {
    // HIL R1: monotone non-decreasing tier defaults — local 3000 / mid 6000 /
    // large 12000 / frontier 20000 — in lockstep with CONTEXT_PROFILES and
    // @reactive-agents/core TIER_TOOL_RESULT_PRESERVE.
    const local = resolveCapability({ window: 32768, outputBudget: 2000, dialect: "native-fc", tier: "local" });
    const mid = resolveCapability({ window: 32768, outputBudget: 2000, dialect: "native-fc", tier: "mid" });
    const large = resolveCapability({ window: 200000, outputBudget: 2000, dialect: "native-fc", tier: "large" });
    const frontier = resolveCapability({ window: 200000, outputBudget: 2000, dialect: "native-fc", tier: "frontier" });
    expect(local.toolResultPreserveBudget).toBe(3000);
    expect(mid.toolResultPreserveBudget).toBe(6000);
    expect(large.toolResultPreserveBudget).toBe(12000);
    expect(frontier.toolResultPreserveBudget).toBe(20000);
  });

  it("RA_TOOL_RESULT_BUDGET_CHARS overrides the tier default (ablation knob)", () => {
    process.env.RA_TOOL_RESULT_BUDGET_CHARS = "777";
    try {
      const cap = resolveCapability({ window: 32768, outputBudget: 2000, dialect: "native-fc", tier: "mid" });
      expect(cap.toolResultPreserveBudget).toBe(777);
    } finally {
      delete process.env.RA_TOOL_RESULT_BUDGET_CHARS;
    }
  });

  it("toolResultPreserveBudget is independent of window size (decoupled from recency)", () => {
    // The previous design conflated "fits in window" with "fits in attention"
    // (project-results used recencyBudgetChars = window*0.35*4). Verify the
    // two budgets are now decoupled — preserve stays at tier default
    // regardless of window scale.
    const tinyWindow = resolveCapability({ window: 1000, outputBudget: 100, dialect: "native-fc", tier: "local" });
    const hugeWindow = resolveCapability({ window: 200000, outputBudget: 2000, dialect: "native-fc", tier: "local" });
    expect(tinyWindow.toolResultPreserveBudget).toBe(3000);
    expect(hugeWindow.toolResultPreserveBudget).toBe(3000);
    // recency still scales with window
    expect(tinyWindow.recencyBudgetChars).toBeLessThan(hugeWindow.recencyBudgetChars);
  });
});

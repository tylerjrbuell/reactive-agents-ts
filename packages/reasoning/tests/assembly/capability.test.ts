import { describe, it, expect } from "bun:test";
import { recencyBudgetCharsForWindow, resolveCapability } from "../../src/assembly/capability.js";

describe("resolveCapability — single source; budgets derived", () => {
  it("derives the per-result budget from the window alone, with a 32K ceiling and a 1.2K floor", () => {
    const cap = resolveCapability({ window: 15360, outputBudget: 2000, dialect: "native-fc", tier: "local" });
    expect(cap.recencyBudgetChars).toBe(15_360);
    expect(recencyBudgetCharsForWindow(32_768)).toBe(32_000);
    expect(recencyBudgetCharsForWindow(1000)).toBe(1200);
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
  it("the budget is the same for every tier and output reserve at one window", () => {
    const budgets = (["local", "mid", "large", "frontier"] as const).map(
      (tier, i) => resolveCapability({ window: 32_768, outputBudget: 1000 * (i + 1), dialect: "native-fc", tier }).recencyBudgetChars,
    );
    expect(new Set(budgets)).toEqual(new Set([32_000]));
  });

  it("RA_TOOL_RESULT_BUDGET_CHARS overrides the window's budget (ablation knob)", () => {
    process.env.RA_TOOL_RESULT_BUDGET_CHARS = "777";
    try {
      const cap = resolveCapability({ window: 32768, outputBudget: 2000, dialect: "native-fc", tier: "mid" });
      expect(cap.recencyBudgetChars).toBe(777);
    } finally {
      delete process.env.RA_TOOL_RESULT_BUDGET_CHARS;
    }
  });
});

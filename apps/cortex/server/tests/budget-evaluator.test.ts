// Run: bun run repo test apps/cortex/server/tests/budget-evaluator.test.ts
//
// The pure budget rules: windows, state thresholds, projected burn, which budgets cover a run,
// the per-run cap, free (local) providers, and body validation.
import { describe, expect, it } from "bun:test";
import {
  budgetApplies,
  budgetLabel,
  evaluateBudget,
  isFreeProvider,
  MAX_LIMIT_USD,
  modelKeyOf,
  perRunCapOf,
  stateOf,
  usdText,
  validateBudgetInput,
  windowOf,
  type Budget,
} from "../services/budget-evaluator.js";

const T = Date.UTC(2026, 11, 2, 12, 0, 0); // 2026-12-02 12:00 UTC

const budget = (o: Partial<Budget> = {}): Budget => ({
  id: "b1",
  scope: "global",
  scopeId: null,
  period: "day",
  limitUsd: 10,
  warnPct: 80,
  enabled: true,
  createdAt: 0,
  updatedAt: 0,
  ...o,
});

describe("windows", () => {
  it("a day is the UTC calendar day and a month the UTC calendar month", () => {
    expect(windowOf("day", T)).toEqual({ start: Date.UTC(2026, 11, 2), end: Date.UTC(2026, 11, 3), key: "2026-12-02" });
    expect(windowOf("month", T)).toEqual({ start: Date.UTC(2026, 11, 1), end: Date.UTC(2027, 0, 1), key: "2026-12" });
  });
  it("the instant of midnight belongs to the new window", () => {
    expect(windowOf("day", Date.UTC(2026, 11, 3)).key).toBe("2026-12-03");
    expect(windowOf("month", Date.UTC(2027, 0, 1)).key).toBe("2027-01");
  });
});

describe("state", () => {
  it("ok below the warn threshold, warn from it, exceeded at the limit", () => {
    expect(stateOf(7.99, 10, 80)).toBe("ok");
    expect(stateOf(8, 10, 80)).toBe("warn");
    expect(stateOf(9.99, 10, 80)).toBe("warn");
    expect(stateOf(10, 10, 80)).toBe("exceeded");
    expect(stateOf(25, 10, 80)).toBe("exceeded");
  });
  it("a budget with no usable limit never trips", () => {
    expect(stateOf(5, 0, 80)).toBe("ok");
  });
});

describe("evaluateBudget", () => {
  it("measures spend, percent and what is left, and carries the window", () => {
    const s = evaluateBudget({ ...budget(), period: "day" }, { usd: 8.5, complete: true }, T);
    expect(s.state).toBe("warn");
    expect(s.pct).toBeCloseTo(85);
    expect(s.remainingUsd).toBeCloseTo(1.5);
    expect(s.window.key).toBe("2026-12-02");
    expect(s.complete).toBe(true);
  });
  it("projects the pace to the end of the window and says when it crosses the limit", () => {
    // 4 USD by noon = 8 by midnight: under 10.
    const under = evaluateBudget({ ...budget(), period: "day" }, { usd: 4, complete: true }, T);
    expect(under.projectedUsd).toBeCloseTo(8);
    expect(under.projectedToExceed).toBe(false);
    // 6 USD by noon = 12 by midnight: crosses.
    const over = evaluateBudget({ ...budget(), period: "day" }, { usd: 6, complete: true }, T);
    expect(over.projectedUsd).toBeCloseTo(12);
    expect(over.projectedToExceed).toBe(true);
  });
  it("gives no projection with no spend or in the first minutes of a window, and none once exceeded", () => {
    expect(evaluateBudget({ ...budget(), period: "day" }, { usd: 0, complete: true }, T).projectedUsd).toBeUndefined();
    expect(evaluateBudget({ ...budget(), period: "day" }, { usd: 1, complete: true }, Date.UTC(2026, 11, 2, 0, 30)).projectedUsd).toBeUndefined();
    expect(evaluateBudget({ ...budget(), period: "day" }, { usd: 11, complete: true }, T).projectedToExceed).toBe(false);
  });
  it("an unpriced run makes the measure a lower bound, never a guess", () => {
    expect(evaluateBudget({ ...budget(), period: "day" }, { usd: 1, complete: false }, T).complete).toBe(false);
  });
});

describe("which budgets cover a run", () => {
  const target = { agentId: "a1", provider: "anthropic", model: "claude-sonnet-4-6" };
  it("global covers every run; agent and model only theirs; disabled covers nothing", () => {
    expect(budgetApplies(budget(), target)).toBe(true);
    expect(budgetApplies(budget({ scope: "agent", scopeId: "a1" }), target)).toBe(true);
    expect(budgetApplies(budget({ scope: "agent", scopeId: "a2" }), target)).toBe(false);
    expect(budgetApplies(budget({ scope: "model", scopeId: "anthropic/claude-sonnet-4-6" }), target)).toBe(true);
    expect(budgetApplies(budget({ scope: "model", scopeId: "anthropic/claude-haiku-4-5" }), target)).toBe(false);
    expect(budgetApplies(budget({ enabled: false }), target)).toBe(false);
  });
  it("model key is provider/model like the cost rollup", () => {
    expect(modelKeyOf("ollama", "qwen3:4b")).toBe("ollama/qwen3:4b");
    expect(modelKeyOf(null, null)).toBeNull();
  });
});

describe("free (local) providers", () => {
  it("ollama, litellm and test are free; a cloud provider and a missing one are not", () => {
    expect(isFreeProvider("ollama")).toBe(true);
    expect(isFreeProvider("Test")).toBe(true);
    expect(isFreeProvider("litellm")).toBe(true);
    expect(isFreeProvider("anthropic")).toBe(false);
    expect(isFreeProvider(undefined)).toBe(false);
  });
});

describe("per-run cap", () => {
  const runBudgets = [
    budget({ id: "r1", period: "run", limitUsd: 0.5, warnPct: 80 }),
    budget({ id: "r2", period: "run", limitUsd: 0.2, warnPct: 50, scope: "agent", scopeId: "a1" }),
    budget({ id: "d", period: "day", limitUsd: 0.01 }),
    budget({ id: "off", period: "run", limitUsd: 0.05, enabled: false }),
  ];
  it("is the smallest enabled run budget that covers the run, in the framework's costLimit and warningRatio", () => {
    expect(perRunCapOf(runBudgets, { agentId: "a1", provider: "anthropic", model: "m" })).toEqual({ costLimit: 0.2, warningRatio: 0.5 });
    expect(perRunCapOf(runBudgets, { agentId: "a2", provider: "anthropic", model: "m" })).toEqual({ costLimit: 0.5, warningRatio: 0.8 });
  });
  it("is absent with no run budget, and absent for a free (local) provider", () => {
    expect(perRunCapOf([budget({ period: "day" })], { provider: "anthropic" })).toBeUndefined();
    expect(perRunCapOf(runBudgets, { agentId: "a1", provider: "ollama", model: "qwen3:4b" })).toBeUndefined();
  });
});

describe("validateBudgetInput", () => {
  const good = { scope: "global", period: "month", limitUsd: 50 };
  it("accepts a valid body and fills the defaults", () => {
    expect(validateBudgetInput(good)).toEqual({ ok: true, value: { scope: "global", scopeId: null, period: "month", limitUsd: 50, warnPct: 80, enabled: true } });
  });
  it("refuses a bad scope, period, limit, warn percent and a missing or malformed scope id", () => {
    const err = (o: Record<string, unknown>) => {
      const r = validateBudgetInput({ ...good, ...o });
      return r.ok ? "ok" : r.error;
    };
    expect(err({ scope: "team" })).toContain("scope");
    expect(err({ period: "week" })).toContain("period");
    expect(err({ limitUsd: 0 })).toContain("above 0");
    expect(err({ limitUsd: -3 })).toContain("above 0");
    expect(err({ limitUsd: MAX_LIMIT_USD + 1 })).toContain("at most");
    expect(err({ warnPct: 100 })).toContain("1 to 99");
    expect(err({ warnPct: 12.5 })).toContain("1 to 99");
    expect(err({ scope: "agent" })).toContain("scopeId is required");
    expect(err({ scope: "model", scopeId: "gpt-4o" })).toContain("provider/model");
  });
  it("a global budget ignores a stray scope id", () => {
    const r = validateBudgetInput({ ...good, scopeId: "x" });
    expect(r.ok && r.value.scopeId).toBeNull();
  });
});

describe("text", () => {
  it("usd keeps significant digits for small amounts", () => {
    expect(usdText(0)).toBe("$0.00");
    expect(usdText(12.345)).toBe("$12.35");
    expect(usdText(0.0042)).toBe("$0.0042");
    expect(usdText(0.25)).toBe("$0.25");
  });
  it("labels name the scope and period in words", () => {
    expect(budgetLabel({ scope: "global", scopeId: null, period: "day" })).toBe("Daily budget for all runs");
    expect(budgetLabel({ scope: "agent", scopeId: "a1", period: "month" }, "Researcher")).toBe("Monthly budget for Researcher");
    expect(budgetLabel({ scope: "model", scopeId: "openai/gpt-4o", period: "run" })).toBe("Per-run cap for openai/gpt-4o");
  });
});

import { describe, it, expect } from "bun:test";
import { shouldSkipClassifierEvaluation } from "../../src/kernel/capabilities/reflect/strategy-evaluator.js";

describe("shouldSkipClassifierEvaluation (W2d 2.6)", () => {
  it("treats 'low' and 'skip' as skip-eligible", () => {
    expect(shouldSkipClassifierEvaluation("low")).toBe(true);
    expect(shouldSkipClassifierEvaluation("skip")).toBe(true);
  });
  it("does not skip for trusted or absent reliability", () => {
    expect(shouldSkipClassifierEvaluation("high")).toBe(false);
    expect(shouldSkipClassifierEvaluation(undefined)).toBe(false);
  });
});

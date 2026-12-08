// Run: bun test packages/reasoning/tests/kernel/seam-strict-call-budget.test.ts --timeout 20000
//
// Strict cost ceiling (`.withBudget({ costLimit, strict: true })`): each kernel
// think call is priced BEFORE it starts. Pure verdict pins here; the wired
// behavior (maxTokens lowered on the wire, refusal ends the run
// `budget_exceeded`) is in seam-strict-call-gate.test.ts.
import { describe, expect, it } from "bun:test";
import {
  MIN_STRICT_OUTPUT_TOKENS,
  STRICT_INPUT_MARGIN,
  UNBOUNDED_OUTPUT_ASSUMPTION_TOKENS,
  refusalOfVerdict,
  strictCallVerdict,
  type StrictCallArgs,
} from "../../src/kernel/loop/strict-call-budget.js";

// $1 / 1M input, $10 / 1M output.
const RATES = { inputPerMillion: 1, outputPerMillion: 10 };
const base: StrictCallArgs = {
  costLimit: 1,
  spendUsd: 0,
  spendComplete: true,
  inputTokens: 1000,
  requestedMaxTokens: 4000,
  rates: RATES,
};
const inputCost = (tokens: number) => (Math.ceil(tokens * STRICT_INPUT_MARGIN) * RATES.inputPerMillion) / 1e6;

describe("strictCallVerdict", () => {
  it("fits: the worst case is within the remaining allowance", () => {
    const v = strictCallVerdict(base);
    expect(v.kind).toBe("fits");
    if (v.kind === "fits") expect(v.worstCaseUsd).toBeCloseTo(inputCost(1000) + 4000 * 10 / 1e6, 10);
  });

  it("lowers maxTokens to what fits, and the lowered worst case stays within the limit", () => {
    // remaining $0.02: input 0.0011 -> room 0.0189 -> 1890 output tokens at $10/1M.
    const v = strictCallVerdict({ ...base, costLimit: 0.02 });
    expect(v.kind).toBe("lowered");
    if (v.kind !== "lowered") return;
    expect(v.maxTokens).toBeLessThan(4000);
    expect(v.maxTokens).toBe(1890);
    expect(v.requestedMaxTokens).toBe(4000);
    expect(v.worstCaseUsd).toBeLessThanOrEqual(0.02);
  });

  it("measures against what is left: spend so far shrinks the allowance", () => {
    const v = strictCallVerdict({ ...base, costLimit: 0.05, spendUsd: 0.04 });
    expect(v.kind).toBe("lowered");
    if (v.kind === "lowered") expect(0.04 + v.worstCaseUsd).toBeLessThanOrEqual(0.05);
  });

  it("nothing fits: fewer than the minimum useful output tokens remain", () => {
    // room for ~10 output tokens only.
    const v = strictCallVerdict({ ...base, costLimit: 0.0012 });
    expect(v.kind).toBe("nothing-fits");
    expect(MIN_STRICT_OUTPUT_TOKENS).toBeGreaterThan(10);
  });

  it("nothing fits: the prompt alone costs more than the allowance", () => {
    expect(strictCallVerdict({ ...base, costLimit: 0.0005 }).kind).toBe("nothing-fits");
  });

  it("nothing fits once the limit is already spent", () => {
    expect(strictCallVerdict({ ...base, costLimit: 0.05, spendUsd: 0.05 }).kind).toBe("nothing-fits");
  });

  it("unknown model price refuses", () => {
    expect(strictCallVerdict({ ...base, rates: undefined })).toEqual({ kind: "unknown-price", reason: "model" });
  });

  it("unpriced earlier spend refuses: a ceiling cannot be stated on a lower bound", () => {
    expect(strictCallVerdict({ ...base, spendComplete: false })).toEqual({ kind: "unknown-price", reason: "spend" });
  });

  it("a call with no maxTokens is priced at the unbounded assumption and lowered to an explicit cap", () => {
    // 64000 output tokens = $0.64 > $0.1 allowance.
    const v = strictCallVerdict({ ...base, costLimit: 0.1, requestedMaxTokens: undefined });
    expect(v.kind).toBe("lowered");
    if (v.kind !== "lowered") return;
    expect(v.requestedMaxTokens).toBeUndefined();
    expect(v.maxTokens).toBeLessThan(UNBOUNDED_OUTPUT_ASSUMPTION_TOKENS);
    expect(v.worstCaseUsd).toBeLessThanOrEqual(0.1);
  });

  it("a call with no maxTokens whose unbounded worst case fits stays unchanged", () => {
    expect(strictCallVerdict({ ...base, costLimit: 10, requestedMaxTokens: undefined }).kind).toBe("fits");
  });

  it("free output (local model): fits while the prompt is within the allowance", () => {
    const free = { inputPerMillion: 0, outputPerMillion: 0 };
    expect(strictCallVerdict({ ...base, rates: free }).kind).toBe("fits");
  });

  it("never exceeds the limit for any allowance (sweep)", () => {
    for (let limit = 0.001; limit < 0.2; limit += 0.0037) {
      const v = strictCallVerdict({ ...base, costLimit: limit });
      if (v.kind === "fits" || v.kind === "lowered") expect(v.worstCaseUsd).toBeLessThanOrEqual(limit);
    }
  });
});

describe("refusalOfVerdict", () => {
  it("maps non-sending verdicts to a refusal and a sending verdict to none", () => {
    expect(refusalOfVerdict({ kind: "fits", worstCaseUsd: 0 }, 1)).toBeUndefined();
    expect(refusalOfVerdict({ kind: "lowered", maxTokens: 1, requestedMaxTokens: 2, worstCaseUsd: 0 }, 1)).toBeUndefined();
    expect(refusalOfVerdict({ kind: "nothing-fits", projectedUsd: 2 }, 1)).toEqual({
      reason: "nothing-fits",
      costLimit: 1,
      projectedUsd: 2,
    });
    expect(refusalOfVerdict({ kind: "unknown-price", reason: "model" }, 1)?.reason).toBe("unknown-price-model");
    expect(refusalOfVerdict({ kind: "unknown-price", reason: "spend" }, 1)?.reason).toBe("unknown-price-spend");
  });
});

import { describe, expect, test } from "bun:test";
import { iterationsLabel, stopHeadline } from "../src/index.js";

describe("iterationsLabel", () => {
  test("prints the count against the cap when both are known", () => {
    expect(iterationsLabel({ iterations: 10, maxIterations: 10 })).toBe("10 of 10 iterations");
    expect(iterationsLabel({ iterations: 6, maxIterations: 10 })).toBe("6 of 10 iterations");
  });
  test("a bare count when the cap is unknown or the count passed it (plan-sized budget)", () => {
    expect(iterationsLabel({ iterations: 3 })).toBe("3 iterations");
    expect(iterationsLabel({ iterations: 1 })).toBe("1 iteration");
    expect(iterationsLabel({ iterations: 12, maxIterations: 10 })).toBe("12 iterations");
  });
  test("nothing when no count is known", () => {
    expect(iterationsLabel({})).toBeUndefined();
    expect(iterationsLabel({ iterations: 0, maxIterations: 10 })).toBeUndefined();
  });
});

describe("stopHeadline with an iteration count", () => {
  test("a max-iterations budget stop names the count and the cap", () => {
    expect(stopHeadline("budget", { reason: "max_iterations", iterations: 10, maxIterations: 10 })).toContain("(10 of 10 iterations)");
  });
  test("without the cap the wording is unchanged", () => {
    expect(stopHeadline("budget", { reason: "max_iterations", iterations: 6 })).toBe(
      "The run reached its iteration limit before it finished. Adjust lets it continue with more iterations.",
    );
  });
});

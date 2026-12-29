// Run: bun test packages/reasoning/tests/kernel/capabilities/reflect/strategy-ladder.test.ts --timeout 15000
//
// W4.5 — the deterministic strategy ladder (reactive → plan-execute-reflect →
// reflexion). Strategy auto-switching is retired (no-op since 0.22), so only
// the pure ladder helpers, which stay public exports, are pinned here.
import { describe, expect, it } from "bun:test";
import {
  DEFAULT_STRATEGY_LADDER,
  KERNEL_STRATEGY_CANDIDATES,
  isDefaultCandidateSet,
  selectLadderStrategy,
} from "../../../../src/kernel/capabilities/reflect/strategy-ladder.js";

describe("W4.5 — strategy ladder (unit)", () => {
  it("candidates are the real registered kernel strategies and non-empty", () => {
    expect(KERNEL_STRATEGY_CANDIDATES.length).toBeGreaterThan(0);
    for (const s of DEFAULT_STRATEGY_LADDER) expect(KERNEL_STRATEGY_CANDIDATES).toContain(s);
  });

  it("selectLadderStrategy walks reactive → plan-execute-reflect → reflexion", () => {
    expect(selectLadderStrategy(["reactive"], KERNEL_STRATEGY_CANDIDATES)).toBe("plan-execute-reflect");
    expect(selectLadderStrategy(["reactive", "plan-execute-reflect"], KERNEL_STRATEGY_CANDIDATES)).toBe("reflexion");
    expect(selectLadderStrategy(["reactive", "plan-execute-reflect", "reflexion"], KERNEL_STRATEGY_CANDIDATES)).toBe("tree-of-thought");
  });

  it("isDefaultCandidateSet distinguishes the canonical set from a custom one", () => {
    expect(isDefaultCandidateSet(KERNEL_STRATEGY_CANDIDATES)).toBe(true);
    expect(isDefaultCandidateSet(["reflexion", "tree-of-thought"])).toBe(false);
  });
});

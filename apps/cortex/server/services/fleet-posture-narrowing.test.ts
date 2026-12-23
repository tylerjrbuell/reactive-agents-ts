// Run: bun run repo test apps/cortex/server/services/fleet-posture-narrowing.test.ts
import { describe, expect, it } from "bun:test";
import { narrowDelegationPolicy } from "@reactive-agents/runtime";
import { toolPostureToDelegationPolicy } from "./fleet-delegation-runner.js";
import { narrowPosture, postureFromDelegationPolicy, resolveLegPosture } from "./fleet-peer-executor.js";
import { TOOL_POSTURE_EFFECTS, type ToolPosture } from "./tool-posture.js";

const POSTURES: readonly ToolPosture[] = [
  "read-only",
  "require-approval",
  "edits-only",
  "auto",
  "answer-for-me",
  "explicit",
];
const CANONICAL = POSTURES.filter((p) => p !== "explicit");
const EFFECTS = ["read", "write", "destructive", "unknown"] as const;

/** Permissiveness of one effect under a posture: deny 0, require-approval 1, allow 2 (gate default for `explicit` is allow). */
function strength(posture: ToolPosture, effect: (typeof EFFECTS)[number]): number {
  const action = TOOL_POSTURE_EFFECTS[posture][effect]?.action ?? "allow";
  return action === "deny" ? 0 : action === "require-approval" ? 1 : 2;
}

/** Oracle: `child` holds no effect more freely than `parent` (independent of any posture rank table). */
function isSubset(child: ToolPosture, parent: ToolPosture): boolean {
  return EFFECTS.every((effect) => strength(child, effect) <= strength(parent, effect));
}

describe("fleet delegation posture narrowing (child is never more permissive than parent)", () => {
  const pairs = POSTURES.flatMap((parent) => POSTURES.map((requested) => ({ parent, requested })));

  it("covers all 36 (parent, requested) pairs", () => {
    expect(pairs.length).toBe(36);
  });

  for (const { parent, requested } of pairs) {
    it(`narrowPosture(${parent}, ${requested}) is a subset of the parent`, () => {
      expect(isSubset(narrowPosture(parent, requested), parent)).toBe(true);
    });

    it(`full path (policy -> runtime narrowing -> posture) ${parent} <- ${requested} is a subset of the parent`, () => {
      const narrowed = narrowDelegationPolicy(
        toolPostureToDelegationPolicy(parent),
        toolPostureToDelegationPolicy(requested),
      );
      const result = postureFromDelegationPolicy(narrowed, parent);
      expect(isSubset(result, parent)).toBe(true);
    });

    it(`runtime path (request posture dropped by mergePolicyRequests) ${parent} <- ${requested} resolves to narrowPosture`, () => {
      const requestedPolicy = toolPostureToDelegationPolicy(requested);
      // `mergePolicyRequests` in the runtime keeps access/egress and drops `posture`.
      const { posture: _dropped, ...withoutPosture } = requestedPolicy;
      const briefPolicy = narrowDelegationPolicy(toolPostureToDelegationPolicy(parent), withoutPosture);
      const result = resolveLegPosture(briefPolicy, requestedPolicy, parent);
      expect(isSubset(result, parent)).toBe(true);
      expect(result).toBe(narrowPosture(parent, requested));
    });
  }

  it("keeps a canonical request that is narrower than a canonical parent unchanged (no collapse to a coarser posture)", () => {
    for (const parent of CANONICAL) {
      for (const requested of CANONICAL) {
        if (CANONICAL.indexOf(requested) > CANONICAL.indexOf(parent)) continue;
        expect(narrowPosture(parent, requested)).toBe(requested);
        const narrowed = narrowDelegationPolicy(
          toolPostureToDelegationPolicy(parent),
          toolPostureToDelegationPolicy(requested),
        );
        expect(postureFromDelegationPolicy(narrowed, parent)).toBe(requested);
      }
    }
  });

  it("round-trips each posture through its own policy without widening (require-approval, edits-only, answer-for-me)", () => {
    for (const posture of POSTURES) {
      expect(postureFromDelegationPolicy(toolPostureToDelegationPolicy(posture))).toBe(posture);
    }
  });

  it("never grants the legacy explicit posture under a canonical parent", () => {
    for (const parent of CANONICAL) {
      expect(narrowPosture(parent, "explicit")).toBe(parent);
    }
    expect(narrowPosture("explicit", "explicit")).toBe("explicit");
  });

  it("caps an explicit parent: canonical requests above edits-only fall back to explicit", () => {
    expect(narrowPosture("explicit", "edits-only")).toBe("edits-only");
    expect(narrowPosture("explicit", "auto")).toBe("explicit");
    expect(narrowPosture("explicit", "answer-for-me")).toBe("explicit");
  });

  it("an auto posture whose egress lost write and shell reads back as explicit, then is capped by the parent", () => {
    const policy = { access: "inherit" as const, posture: "auto" as const, egress: { allowNetwork: true, allowFileWrite: false, allowShell: false } };
    expect(postureFromDelegationPolicy(policy)).toBe("explicit");
    expect(postureFromDelegationPolicy(policy, "auto")).toBe("auto");
    expect(isSubset(postureFromDelegationPolicy(policy, "edits-only"), "edits-only")).toBe(true);
  });

  it("read-only access always reads back as read-only, even when a posture field says otherwise", () => {
    expect(
      postureFromDelegationPolicy({ access: "read-only", posture: "auto" }, "auto"),
    ).toBe("read-only");
  });
});

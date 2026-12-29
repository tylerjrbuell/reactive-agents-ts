// Run: bun run repo test packages/core/tests/check.test.ts
import { describe, it, expect } from "bun:test";
import {
  evaluateCheck,
  type CheckVerdict,
  type CheckStrength,
  type DeclaredCheck,
  type CheckEvaluationInput,
  type CheckEvaluationResult,
} from "../src/index.js";

describe("evaluateCheck (deterministic 3-state Check)", () => {
  it("returns unverified when no checks are declared", () => {
    const input: CheckEvaluationInput = { contractClaims: ["c1"] };
    const result: CheckEvaluationResult = evaluateCheck(input);
    const verdict: CheckVerdict = result.verdict;
    const strength: CheckStrength = result.strength;
    expect(verdict).toBe("unverified");
    expect(strength).toBe("none");
    expect(result.assertionsRun).toBe(0);
    expect(result.failedAssertions).toEqual([]);
    expect(result.uncoveredClaims).toEqual(["c1"]);
  }, 15000);

  it("returns unverified when checks array is empty", () => {
    const result = evaluateCheck({ checks: [], contractClaims: [] });
    expect(result.verdict).toBe("unverified");
    expect(result.strength).toBe("none");
  }, 15000);

  it("returns unverified for strength 'none' even if assertions pass", () => {
    const check: DeclaredCheck = {
      id: "noop",
      strength: "none",
      claimsCovered: ["c1"],
      assertions: [{ name: "non-empty", passed: true }],
    };
    const result = evaluateCheck({ checks: [check], contractClaims: ["c1"] });
    expect(result.verdict).toBe("unverified");
    expect(result.strength).toBe("none");
  }, 15000);

  it("returns unverified for strength 'weak' (shape-only) even when all assertions pass", () => {
    const check: DeclaredCheck = {
      id: "shape-only",
      strength: "weak",
      claimsCovered: ["c1"],
      assertions: [{ name: "json-valid", passed: true }],
    };
    const result = evaluateCheck({ checks: [check], contractClaims: ["c1"] });
    expect(result.verdict).toBe("unverified");
    expect(result.strength).toBe("weak");
  }, 15000);

  it("returns unverified for strength 'weak' even when a weak assertion fails", () => {
    const check: DeclaredCheck = {
      id: "shape-only",
      strength: "weak",
      claimsCovered: ["c1"],
      assertions: [{ name: "json-valid", passed: false, detail: "bad shape" }],
    };
    const result = evaluateCheck({ checks: [check], contractClaims: ["c1"] });
    expect(result.verdict).toBe("unverified");
    expect(result.strength).toBe("weak");
  }, 15000);

  it("returns verified when strong checks cover all contract claims and every assertion passes", () => {
    const checks: readonly DeclaredCheck[] = [
      {
        id: "sum-check",
        strength: "strong",
        claimsCovered: ["total-amount"],
        assertions: [{ name: "sum-matches-ledger", passed: true }],
      },
      {
        id: "file-check",
        strength: "strong",
        claimsCovered: ["report-written"],
        assertions: [{ name: "file-exists-and-parsed", passed: true }],
      },
    ];
    const result = evaluateCheck({
      checks,
      contractClaims: ["total-amount", "report-written"],
    });
    expect(result.verdict).toBe("verified");
    expect(result.strength).toBe("strong");
    expect(result.assertionsRun).toBe(2);
    expect(result.failedAssertions).toEqual([]);
    expect(result.uncoveredClaims).toEqual([]);
  }, 15000);

  it("returns verified when contractClaims is omitted and strong check declares non-empty covered claims", () => {
    const check: DeclaredCheck = {
      id: "unit-tests",
      strength: "strong",
      claimsCovered: ["tests-pass"],
      assertions: [{ name: "exit-code-0", passed: true }],
    };
    const result = evaluateCheck({ checks: [check] });
    expect(result.verdict).toBe("verified");
    expect(result.strength).toBe("strong");
    expect(result.assertionsRun).toBe(1);
  }, 15000);

  it("returns failed when any strong assertion fails", () => {
    const check: DeclaredCheck = {
      id: "sum-check",
      strength: "strong",
      claimsCovered: ["total-amount"],
      assertions: [
        { name: "currency-valid", passed: true },
        { name: "sum-matches-ledger", passed: false, detail: "expected 184, got 199.75" },
      ],
    };
    const result = evaluateCheck({ checks: [check], contractClaims: ["total-amount"] });
    expect(result.verdict).toBe("failed");
    expect(result.strength).toBe("strong");
    expect(result.assertionsRun).toBe(2);
    expect(result.failedAssertions).toEqual(["sum-matches-ledger"]);
  }, 15000);

  it("returns unverified when strong checks pass but leave a contract claim uncovered", () => {
    const check: DeclaredCheck = {
      id: "sum-check",
      strength: "strong",
      claimsCovered: ["total-amount"],
      assertions: [{ name: "sum-matches-ledger", passed: true }],
    };
    const result = evaluateCheck({
      checks: [check],
      contractClaims: ["total-amount", "rate-source"],
    });
    expect(result.verdict).toBe("unverified");
    expect(result.strength).toBe("strong");
    expect(result.uncoveredClaims).toEqual(["rate-source"]);
  }, 15000);

  it("returns unverified when strong check has zero assertions", () => {
    const check: DeclaredCheck = {
      id: "empty-strong",
      strength: "strong",
      claimsCovered: ["c1"],
      assertions: [],
    };
    const result = evaluateCheck({ checks: [check], contractClaims: ["c1"] });
    expect(result.verdict).toBe("unverified");
    expect(result.strength).toBe("strong");
    expect(result.assertionsRun).toBe(0);
  }, 15000);

  it("returns unverified when strong check covers no claims and contractClaims is omitted", () => {
    const check: DeclaredCheck = {
      id: "unmapped-strong",
      strength: "strong",
      claimsCovered: [],
      assertions: [{ name: "a1", passed: true }],
    };
    const result = evaluateCheck({ checks: [check] });
    expect(result.verdict).toBe("unverified");
  }, 15000);
});

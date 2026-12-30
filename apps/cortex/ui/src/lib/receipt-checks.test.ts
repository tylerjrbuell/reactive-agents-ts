import { describe, expect, test } from "bun:test";
import { receiptChecksOf } from "./receipt-checks.js";

describe("receiptChecksOf", () => {
  test("returns empty view when receipt is absent or has no deterministic checks", () => {
    expect(receiptChecksOf(null)).toEqual({ verdict: null, rows: [], uncoveredClaims: [] });
    expect(receiptChecksOf({ verdict: "tool-grounded" })).toEqual({ verdict: null, rows: [], uncoveredClaims: [] });
  });

  test("projects pass, fail, and refused rows with concrete evidence from declared checks and policy refusal", () => {
    const view = receiptChecksOf({
      verdict: "tool-grounded",
      checkVerdict: "failed",
      checks: [
        {
          id: "file-write-check",
          strength: "strong",
          claimsCovered: ["report.md"],
          assertions: [
            { name: "file-write", passed: true, detail: "report.md exists (312 B)" },
            { name: "verifyCommand", passed: false, detail: "bun test exited 1" },
          ],
        },
        {
          id: "policy-root",
          label: "policyRefused",
          status: "refused",
          evidence: "outside working root (/etc/hosts)",
        },
      ],
      checkResult: {
        verdict: "failed",
        strength: "strong",
        assertionsRun: 2,
        failedAssertions: ["verifyCommand"],
        uncoveredClaims: ["deploy-status"],
        reason: "1 strong check assertion(s) failed",
      },
    });

    expect(view.verdict).toBe("refused");
    expect(view.rows).toEqual([
      { id: "file-write-check:0", label: "file-write", status: "pass", evidence: "report.md exists (312 B)", strength: "strong" },
      { id: "file-write-check:1", label: "verifyCommand", status: "fail", evidence: "bun test exited 1", strength: "strong" },
      { id: "policy-root", label: "policyRefused", status: "refused", evidence: "outside working root (/etc/hosts)" },
    ]);
    expect(view.uncoveredClaims).toEqual(["deploy-status"]);
    expect(view.caveat).toBeUndefined();
  });

  test("adds an honest caveat when only weak checks or deliverable existence checks ran", () => {
    const view = receiptChecksOf({
      verdict: "tool-grounded",
      checkVerdict: "unverified",
      checkResult: {
        verdict: "unverified",
        strength: "weak",
        assertionsRun: 0,
        failedAssertions: [],
        uncoveredClaims: [],
        reason: "weak checks cannot verify claims",
      },
      deliverables: [{ spec: "report.md", produced: true }],
    });

    expect(view.verdict).toBe("unverified");
    expect(view.rows.some((r) => r.label === "file-write" && r.status === "pass" && r.evidence.includes("report.md"))).toBe(true);
    expect(view.caveat).toContain("not semantic correctness");
  });

  test("projects top-level policyRefused and verify-command interventions", () => {
    const view = receiptChecksOf({
      verdict: "failed",
      policyRefused: true,
      policyRefusalReason: "outside working root",
      interventions: [
        {
          actor: "verify-command",
          authorityClass: "deterministic",
          evidence: "exit 0",
          whatChanged: "accepted exit gate",
          iter: 2,
        },
      ],
    });
    expect(view.verdict).toBe("refused");
    expect(view.rows).toEqual([
      { id: "intervention-verify-0", label: "verifyCommand", status: "pass", evidence: "exit 0", strength: "weak" },
      { id: "policy-refused", label: "policyRefused", status: "refused", evidence: "outside working root" },
    ]);
  });
});

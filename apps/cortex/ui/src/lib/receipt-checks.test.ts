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

  test("strips LLM-facing [Tool error: ...] and [Recovery guidance: ...] wrappers and truncates cleanly at word boundary", () => {
    const view = receiptChecksOf({
      verdict: "failed",
      policyRefused: true,
      policyRefusalReason:
        "[Tool error: Access denied: path /etc/hosts is outside the working root.] [Recovery guidance: If this file is needed, ask the user to grant access via additionalRoots or work within the workspace.]",
    });
    expect(view.rows).toHaveLength(1);
    const ev = view.rows[0]!.evidence;
    expect(ev).not.toContain("[Tool error:");
    expect(ev).not.toContain("[Recovery guidance:");
    expect(ev).toContain("Access denied: path /etc/hosts is outside the working root.");

    // Long refusal string truncates at the last whitespace boundary before cap + ellipsis (never mid-word).
    const longReason =
      "[Tool error: Policy refused shell command because the target path lies outside the configured workspace boundary and requires explicit operator approval before continuing with any filesystem mutation in restricted directories] [Recovery guidance: If th";
    const longView = receiptChecksOf({
      verdict: "failed",
      policyRefused: true,
      policyRefusalReason: longReason,
    });
    const longEv = longView.rows[0]!.evidence;
    expect(longEv).not.toContain("[Tool error:");
    expect(longEv).not.toContain("[Recovery guidance:");
    expect(longEv).not.toMatch(/If th$/);
    expect(longEv.endsWith("…")).toBe(true);
    // The word immediately before "…" must be a complete word from the source, never a partial slice.
    const beforeEllipsis = longEv.slice(0, -1).split(/\s+/).at(-1)!;
    expect(longReason).toMatch(new RegExp(`\\b${beforeEllipsis}\\b`));
  });

  test("surfaces an honest meta-tool-only caveat when only skill/meta-tools ran and no external checks ran", () => {
    const view = receiptChecksOf(
      { verdict: "ungrounded", toolsUsed: [], toolCallStats: { ok: 0, failed: 0 } },
      { invokedTools: ["activate-skill"] },
    );
    expect(view.verdict).toBeNull();
    expect(view.rows).toEqual([]);
    expect(view.caveat).toBe("Skill / meta-tool call only — no external workspace or web checks run.");

    const viaReceipt = receiptChecksOf({ verdict: "ungrounded", toolsUsed: ["load_mcp_server"] });
    expect(viaReceipt.caveat).toBe("Skill / meta-tool call only — no external workspace or web checks run.");

    // External tool present -> no meta-tool-only caveat
    const external = receiptChecksOf(
      { verdict: "tool-grounded", toolsUsed: ["file-read"] },
      { invokedTools: ["activate-skill", "file-read"] },
    );
    expect(external.caveat).toBeUndefined();
  });
});

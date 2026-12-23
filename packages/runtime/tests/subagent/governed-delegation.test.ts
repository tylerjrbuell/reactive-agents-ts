// Run: bun test packages/runtime/tests/subagent/governed-delegation.test.ts --timeout 15000
import { describe, expect, it } from "bun:test";
import { Schema } from "effect";
import { deriveRunAssessment } from "@reactive-agents/core";
import {
  DelegationBriefSchema,
  DelegationReportSchema,
  carveChildBudget,
  narrowDelegationPolicy,
  verifyChildDelegationReceipt,
  type DelegationBrief,
  type DelegationReport,
} from "../../src/builder/build-effect/governed-delegation.js";
import { toolPolicyGate } from "../../src/builder/build-effect/sub-agent-delegation-policy.js";

describe("carveChildBudget", () => {
  it("carves tokens, cost, and iterations from parent remaining budget", () => {
    const result = carveChildBudget(
      { maxTokens: 10_000, maxCostUsd: 1.5, maxIterations: 8 },
      { maxTokens: 3_000, maxCostUsd: 0.4, maxIterations: 3 },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.allocated).toEqual({
      maxTokens: 3_000,
      maxCostUsd: 0.4,
      maxIterations: 3,
    });
    expect(result.parentRemainingAfter).toEqual({
      maxTokens: 7_000,
      maxCostUsd: 1.1,
      maxIterations: 5,
    });
  });

  it("prevents sequential double-spend by feeding parentRemainingAfter into the next spawn", () => {
    const first = carveChildBudget({ maxTokens: 5_000, maxCostUsd: 0.5 }, { maxTokens: 3_000, maxCostUsd: 0.3 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = carveChildBudget(first.parentRemainingAfter, { maxTokens: 3_000, maxCostUsd: 0.3 });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.deniedDimension).toBe("tokens");
  });

  it("fails closed when child requests more than parent remaining", () => {
    const overTokens = carveChildBudget({ maxTokens: 1_000 }, { maxTokens: 1_001 });
    expect(overTokens.ok).toBe(false);
    if (!overTokens.ok) expect(overTokens.deniedDimension).toBe("tokens");

    const overCost = carveChildBudget({ maxCostUsd: 0.25 }, { maxCostUsd: 0.26 });
    expect(overCost.ok).toBe(false);
    if (!overCost.ok) expect(overCost.deniedDimension).toBe("cost");

    const overIterations = carveChildBudget({ maxIterations: 2 }, { maxIterations: 3 });
    expect(overIterations.ok).toBe(false);
    if (!overIterations.ok) expect(overIterations.deniedDimension).toBe("iterations");
  });

  it("fails closed when parent remaining budget is zero or negative", () => {
    const zeroTokens = carveChildBudget({ maxTokens: 0 }, { maxTokens: 1 });
    expect(zeroTokens.ok).toBe(false);
    if (!zeroTokens.ok) expect(zeroTokens.deniedDimension).toBe("tokens");

    const zeroCost = carveChildBudget({ maxCostUsd: 0 }, { maxCostUsd: 0.01 });
    expect(zeroCost.ok).toBe(false);
    if (!zeroCost.ok) expect(zeroCost.deniedDimension).toBe("cost");

    const negativeRem = carveChildBudget({ maxTokens: -50 }, { maxTokens: 10 });
    expect(negativeRem.ok).toBe(false);
    if (!negativeRem.ok) expect(negativeRem.deniedDimension).toBe("tokens");
  });

  it("fails closed when child omits a dimension that the parent bounds", () => {
    const unboundedChild = carveChildBudget({ maxTokens: 1_000 }, {});
    expect(unboundedChild.ok).toBe(false);
    if (!unboundedChild.ok) expect(unboundedChild.deniedDimension).toBe("tokens");
  });

  it("fails closed on negative or non-finite requested amounts", () => {
    const neg = carveChildBudget({ maxTokens: 1_000 }, { maxTokens: -5 });
    expect(neg.ok).toBe(false);
    if (!neg.ok) expect(neg.deniedDimension).toBe("invalid");

    const nan = carveChildBudget({ maxCostUsd: 1 }, { maxCostUsd: Number.NaN });
    expect(nan.ok).toBe(false);
    if (!nan.ok) expect(nan.deniedDimension).toBe("invalid");
  });

  it("avoids floating-point drift when carving USD amounts", () => {
    const result = carveChildBudget({ maxCostUsd: 0.3 }, { maxCostUsd: 0.1 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.parentRemainingAfter.maxCostUsd).toBe(0.2);
  });
});

describe("narrowDelegationPolicy", () => {
  it("intersects allow lists and unions deny lists so denied tools cannot be re-allowed", () => {
    const narrowed = narrowDelegationPolicy(
      {
        allow: ["file-read", "web-search", "grep"],
        deny: ["shell-execute", "file-write"],
        access: "inherit",
      },
      {
        allow: ["file-read", "shell-execute", "http-fetch"],
        deny: ["web-search"],
        access: "read-only",
      },
    );

    expect(narrowed.allow).toEqual(["file-read"]);
    expect(narrowed.deny).toEqual(["shell-execute", "file-write", "web-search"]);
    expect(narrowed.access).toBe("read-only");

    const gate = toolPolicyGate(narrowed);
    expect(gate?.("file-read")).toBe(true);
    expect(gate?.("shell-execute")).toBe(false);
    expect(gate?.("http-fetch")).toBe(false);
    expect(gate?.("web-search")).toBe(false);
    expect(gate?.("file-write")).toBe(false);
  });

  it("cannot widen parent read-only access back to inherit", () => {
    const narrowed = narrowDelegationPolicy(
      { access: "read-only" },
      { access: "inherit" },
    );
    expect(narrowed.access).toBe("read-only");
  });

  it("preserves parent allow list when child omits allow", () => {
    const narrowed = narrowDelegationPolicy(
      { allow: ["file-read", "grep"], deny: ["file-write"] },
      { deny: ["grep"] },
    );
    expect(narrowed.allow).toEqual(["file-read", "grep"]);
    expect(narrowed.deny).toEqual(["file-write", "grep"]);
  });

  it("can only tighten egress flags and never widen them", () => {
    const narrowed = narrowDelegationPolicy(
      {
        egress: {
          allowNetwork: false,
          allowFileWrite: true,
          allowShell: false,
        },
      },
      {
        egress: {
          allowNetwork: true,
          allowFileWrite: false,
          allowShell: true,
        },
      },
    );

    expect(narrowed.egress).toEqual({
      allowNetwork: false,
      allowFileWrite: false,
      allowShell: false,
    });
  });

  it("inherits parent egress when child omits egress", () => {
    const narrowed = narrowDelegationPolicy(
      {
        egress: {
          allowNetwork: true,
          allowFileWrite: false,
          allowShell: false,
        },
      },
      {},
    );

    expect(narrowed.egress).toEqual({
      allowNetwork: true,
      allowFileWrite: false,
      allowShell: false,
    });
  });

  it("handles empty parent allow list by keeping child allow empty", () => {
    const narrowed = narrowDelegationPolicy(
      { allow: [] },
      { allow: ["file-read"] },
    );
    expect(narrowed.allow).toEqual([]);
  });

  it("read-only parent cannot be escalated by auto/answer-for-me child", () => {
    expect(narrowDelegationPolicy({ posture: "read-only" }, { posture: "auto" }).posture).toBe("read-only");
    expect(narrowDelegationPolicy({ posture: "read-only" }, { posture: "answer-for-me" }).posture).toBe("read-only");
  });

  it("edits-only parent cannot be escalated by auto/answer-for-me child", () => {
    expect(narrowDelegationPolicy({ posture: "edits-only" }, { posture: "auto" }).posture).toBe("edits-only");
    expect(narrowDelegationPolicy({ posture: "edits-only" }, { posture: "answer-for-me" }).posture).toBe("edits-only");
  });

  it("keeps a child posture narrower than the parent", () => {
    expect(narrowDelegationPolicy({ posture: "auto" }, { posture: "read-only" }).posture).toBe("read-only");
  });

  it("preserves a one-sided posture", () => {
    expect(narrowDelegationPolicy({ posture: "edits-only" }, {}).posture).toBe("edits-only");
    expect(narrowDelegationPolicy({}, { posture: "require-approval" }).posture).toBe("require-approval");
  });

  it("omits the posture key when neither side sets it", () => {
    expect("posture" in narrowDelegationPolicy({ allow: ["a"] }, {})).toBe(false);
  });
});

describe("DelegationBrief and DelegationReport schemas", () => {
  it("round-trips valid DelegationBrief and DelegationReport via Effect Schema", () => {
    const brief: DelegationBrief = {
      schemaVersion: "c5-delegation-brief.v1",
      delegationId: "del-1",
      parentTaskId: "task-parent",
      childName: "researcher",
      objective: "Inspect repo ownership rules",
      budget: { maxTokens: 2_000, maxCostUsd: 0.1, maxIterations: 3 },
      policy: {
        allow: ["file-read"],
        deny: ["shell-execute"],
        access: "read-only",
        egress: { allowNetwork: false, allowFileWrite: false, allowShell: false },
      },
      depth: 1,
      maxDepth: 2,
      issuedAt: "2026-12-20T15:00:00.000Z",
    };

    const decodedBrief = Schema.decodeUnknownSync(DelegationBriefSchema)(brief);
    expect(decodedBrief).toEqual(brief);

    const report: DelegationReport = {
      schemaVersion: "c5-delegation-report.v1",
      delegationId: "del-1",
      childRunId: "run-child-1",
      reportedStatus: "completed",
      summary: "Verified ownership rules.",
      claimedTokensUsed: 850,
      claimedCostUsd: 0.02,
      artifacts: [
        {
          id: "art-1",
          kind: "text",
          mediaType: "text/plain",
          content: "ownership verified",
        },
      ],
      completedAt: "2026-12-20T15:00:10.000Z",
    };

    const decodedReport = Schema.decodeUnknownSync(DelegationReportSchema)(report);
    expect(decodedReport).toEqual(report);
  });
});

describe("verifyChildDelegationReceipt", () => {
  const baseReport: DelegationReport = {
    schemaVersion: "c5-delegation-report.v1",
    delegationId: "del-1",
    childRunId: "run-child-1",
    reportedStatus: "completed",
    summary: "Done.",
    claimedTokensUsed: 900,
    claimedCostUsd: 0.03,
  };

  it("passes when reported completed status matches receipt and trace evidence within budget", () => {
    const assessment = deriveRunAssessment({
      runId: "run-child-1",
      trace: { outcome: "completed", iterations: 2, durationMs: 420 },
      receipt: { verdict: "tool-grounded", confidence: 0.92, toolCallsOk: 2, toolCallsFailed: 0 },
      btps: { totalBilledTokens: 900, solvedTasks: 1, estimatedCostUsd: 0.03 },
    });

    const result = verifyChildDelegationReceipt(baseReport, assessment, {
      maxTokens: 2_000,
      maxCostUsd: 0.1,
    });

    expect(result.verified).toBe(true);
    expect(result.effectiveStatus).toBe("completed");
    expect(result.receiptVerdict).toBe("tool-grounded");
    expect(result.mismatches).toEqual([]);
  });

  it("catches a forged completed report when trace outcome failed or verdict is failed", () => {
    const assessment = deriveRunAssessment({
      runId: "run-child-1",
      trace: { outcome: "failed", iterations: 1 },
      receipt: { verdict: "failed", toolCallsOk: 0, toolCallsFailed: 1 },
    });

    const result = verifyChildDelegationReceipt(baseReport, assessment);

    expect(result.verified).toBe(false);
    expect(result.effectiveStatus).toBe("failed");
    const codes = result.mismatches.map((m) => m.code);
    expect(codes).toContain("status-contradicts-outcome");
    expect(codes).toContain("status-contradicts-verdict");
  });

  it("catches an ungrounded completion self-report", () => {
    const assessment = deriveRunAssessment({
      runId: "run-child-1",
      trace: { outcome: "completed" },
      receipt: { verdict: "ungrounded" },
    });

    const result = verifyChildDelegationReceipt(baseReport, assessment);

    expect(result.verified).toBe(false);
    expect(result.mismatches.map((m) => m.code)).toContain("ungrounded-completion");
  });

  it("fails closed when assessment is missing", () => {
    const result = verifyChildDelegationReceipt(baseReport, null);

    expect(result.verified).toBe(false);
    expect(result.effectiveStatus).toBe("unknown");
    expect(result.receiptVerdict).toBeNull();
    expect(result.mismatches.map((m) => m.code)).toEqual(["missing-assessment"]);
  });

  it("fails closed when receipt evidence is missing from the assessment", () => {
    const assessment = deriveRunAssessment({
      runId: "run-child-1",
      trace: { outcome: "completed" },
    });

    const result = verifyChildDelegationReceipt(baseReport, assessment);

    expect(result.verified).toBe(false);
    expect(result.mismatches.map((m) => m.code)).toContain("missing-receipt");
  });

  it("catches runId mismatch and budget overruns recorded in assessment facts", () => {
    const assessment = deriveRunAssessment({
      runId: "run-other",
      trace: { outcome: "completed" },
      receipt: { verdict: "tool-grounded" },
      btps: { totalBilledTokens: 2_500, estimatedCostUsd: 0.2 },
    });

    const result = verifyChildDelegationReceipt(baseReport, assessment, {
      maxTokens: 2_000,
      maxCostUsd: 0.1,
    });

    expect(result.verified).toBe(false);
    const codes = result.mismatches.map((m) => m.code);
    expect(codes).toContain("run-id-mismatch");
    expect(codes).toContain("budget-exceeded-tokens");
    expect(codes).toContain("budget-exceeded-cost");
  });
});

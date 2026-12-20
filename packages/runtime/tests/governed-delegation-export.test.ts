// Run: bun test packages/runtime/tests/governed-delegation-export.test.ts --timeout 15000
import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { deriveRunAssessment } from "@reactive-agents/core";
import {
  DelegationBriefSchema,
  DelegationBudgetSchema,
  DelegationEgressPolicySchema,
  DelegationReportSchema,
  DelegationReportedStatusSchema,
  DelegationToolPolicySchema,
  carveChildBudget,
  narrowDelegationPolicy,
  verifyChildDelegationReceipt,
  type BudgetDenialDimension,
  type CarvedChildBudgetResult,
  type DelegationBrief,
  type DelegationBudget,
  type DelegationEgressPolicy,
  type DelegationReceiptMismatch,
  type DelegationReceiptMismatchCode,
  type DelegationReceiptVerification,
  type DelegationReport,
  type DelegationReportedStatus,
  type DelegationToolPolicy,
} from "../src/index.js";

describe("governed-delegation barrel exports", () => {
  test("re-exports all governed delegation functions and Effect schemas from package index", () => {
    expect(typeof carveChildBudget).toBe("function");
    expect(typeof narrowDelegationPolicy).toBe("function");
    expect(typeof verifyChildDelegationReceipt).toBe("function");

    expect(Schema.isSchema(DelegationEgressPolicySchema)).toBe(true);
    expect(Schema.isSchema(DelegationToolPolicySchema)).toBe(true);
    expect(Schema.isSchema(DelegationBudgetSchema)).toBe(true);
    expect(Schema.isSchema(DelegationBriefSchema)).toBe(true);
    expect(Schema.isSchema(DelegationReportedStatusSchema)).toBe(true);
    expect(Schema.isSchema(DelegationReportSchema)).toBe(true);
  });

  test("re-exported types and runtime functions compose cleanly", () => {
    const egress: DelegationEgressPolicy = {
      allowNetwork: false,
      allowFileWrite: false,
      allowShell: false,
    };
    const policy: DelegationToolPolicy = narrowDelegationPolicy(
      { allow: ["file-read", "grep"], deny: ["shell-execute"], access: "read-only", egress },
      { allow: ["file-read"], access: "inherit" },
    );
    const budget: DelegationBudget = { maxTokens: 1_000, maxCostUsd: 0.1, maxIterations: 2 };
    const carved: CarvedChildBudgetResult = carveChildBudget(budget, {
      maxTokens: 400,
      maxCostUsd: 0.04,
      maxIterations: 1,
    });
    expect(carved.ok).toBe(true);
    if (!carved.ok) {
      const _dim: BudgetDenialDimension = carved.deniedDimension;
      expect(_dim).toBeDefined();
      return;
    }

    const brief: DelegationBrief = Schema.decodeUnknownSync(DelegationBriefSchema)({
      schemaVersion: "c5-delegation-brief.v1",
      delegationId: "del-export-1",
      parentTaskId: "parent-1",
      childName: "helper",
      objective: "Verify barrel exports",
      budget: carved.allocated,
      policy,
      depth: 1,
      maxDepth: 2,
    });
    expect(brief.delegationId).toBe("del-export-1");

    const status: DelegationReportedStatus = "completed";
    const report: DelegationReport = Schema.decodeUnknownSync(DelegationReportSchema)({
      schemaVersion: "c5-delegation-report.v1",
      delegationId: brief.delegationId,
      childRunId: "child-run-1",
      reportedStatus: status,
      summary: "ok",
    });

    const assessment = deriveRunAssessment({
      runId: "child-run-1",
      trace: { outcome: "completed", iterations: 1 },
      receipt: { verdict: "tool-grounded", toolCallsOk: 1, toolCallsFailed: 0 },
      btps: { totalBilledTokens: 200, estimatedCostUsd: 0.02 },
    });

    const verification: DelegationReceiptVerification = verifyChildDelegationReceipt(
      report,
      assessment,
      carved.allocated,
    );
    const mismatches: readonly DelegationReceiptMismatch[] = verification.mismatches;
    const codes: readonly DelegationReceiptMismatchCode[] = mismatches.map((m) => m.code);
    expect(verification.verified).toBe(true);
    expect(codes).toEqual([]);
  });
});

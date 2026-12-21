import { describe, expect, it } from "bun:test";
import { Schema } from "effect";
import {
  RunAssessmentSchema,
  deriveRunAssessment,
  type RunAssessmentFacts,
} from "../../src/contracts/run-assessment.js";

const decodeAssessment = Schema.decodeUnknownSync(RunAssessmentSchema);

describe("deriveRunAssessment", () => {
  it("derives a complete assessment for a completed run with all sources", () => {
    const facts: RunAssessmentFacts = {
      runId: "run-001",
      assessedAt: "2026-12-20T14:00:00.000Z",
      trace: {
        outcome: "completed",
        durationMs: 1850,
        iterations: 4,
        prefixHashStable: true,
        offLedgerLlmCalls: 0,
        artifacts: [
          {
            id: "art-1",
            kind: "diff",
            mediaType: "text/x-diff",
            format: "unified",
            patch: "--- a/x.ts\n+++ b/x.ts\n",
            filesChanged: ["x.ts"],
          },
          {
            id: "art-2",
            kind: "json",
            mediaType: "application/json",
            value: { ok: true },
          },
        ],
      },
      receipt: {
        verdict: "tool-grounded",
        confidence: 0.92,
        toolsUsedCount: 3,
        toolCallsOk: 5,
        toolCallsFailed: 1,
        deliverablesProduced: 2,
        deliverablesMissing: 0,
        interventionsCount: 0,
      },
      ledger: {
        requirementsSatisfied: 3,
        requirementsOutstanding: 0,
        requirementsBlocked: 0,
        evidenceDeltaTotal: 7,
        artifactCount: 2,
      },
      btps: {
        totalBilledTokens: 2400,
        solvedTasks: 2,
        meanBilledTokens: 1200,
        estimatedCostUsd: 0.0048,
      },
    };

    const result = deriveRunAssessment(facts);
    expect(decodeAssessment(result)).toEqual(result);

    expect(result.schemaVersion).toBe("c5-run-assessment.v1");
    expect(result.runId).toBe("run-001");
    expect(result.assessedAt).toBe("2026-12-20T14:00:00.000Z");
    expect(result.outcome).toBe("completed");
    expect(result.completeness).toBe("complete");
    expect(result.missingSources).toEqual([]);
    expect(result.toolCalls).toEqual({ ok: 5, failed: 1, total: 6, distinctUsed: 3 });
    expect(result.deliverables).toEqual({ produced: 2, missing: 0, complete: true });
    expect(result.requirements).toEqual({
      satisfied: 3,
      outstanding: 0,
      blocked: 0,
      completionRatio: 1,
    });
    expect(result.artifactCount).toBe(2);
    expect(result.artifacts).toHaveLength(2);
    expect(result.efficiency).toEqual({
      totalBilledTokens: 2400,
      solvedTasks: 2,
      btps: 1200,
      meanBilledTokens: 1200,
      estimatedCostUsd: 0.0048,
      prefixHashStable: true,
      offLedgerLlmCalls: 0,
    });
  });

  it("handles failed and aborted runs without fabricating scores", () => {
    const failed = deriveRunAssessment({
      runId: "run-failed",
      trace: { outcome: "failed", durationMs: 900, iterations: 2 },
      receipt: {
        verdict: "failed",
        toolCallsOk: 1,
        toolCallsFailed: 3,
        deliverablesProduced: 0,
        deliverablesMissing: 2,
      },
      btps: {
        totalBilledTokens: 1500,
        solvedTasks: 0,
      },
    });

    expect(decodeAssessment(failed)).toEqual(failed);
    expect(failed.outcome).toBe("failed");
    expect(failed.receiptVerdict).toBe("failed");
    expect(failed.receiptConfidence).toBeNull();
    expect(failed.deliverables.complete).toBe(false);
    expect(failed.efficiency.btps).toBeNull();
    expect(failed.missingSources).toEqual(["ledger"]);
    expect(failed.completeness).toBe("partial");

    const aborted = deriveRunAssessment({
      runId: "run-aborted",
      trace: { outcome: "aborted", durationMs: 250, iterations: 1 },
    });
    expect(decodeAssessment(aborted)).toEqual(aborted);
    expect(aborted.outcome).toBe("aborted");
    expect(aborted.receiptVerdict).toBeNull();
    expect(aborted.receiptConfidence).toBeNull();
    expect(aborted.efficiency.btps).toBeNull();
    expect(aborted.missingSources).toEqual(["receipt", "ledger", "btps"]);
  });

  it("uses honest null for every missing optional metric when only runId is given", () => {
    const result = deriveRunAssessment({ runId: "run-empty" });
    expect(decodeAssessment(result)).toEqual(result);

    expect(result.assessedAt).toBeNull();
    expect(result.outcome).toBe("unknown");
    expect(result.receiptVerdict).toBeNull();
    expect(result.receiptConfidence).toBeNull();
    expect(result.durationMs).toBeNull();
    expect(result.iterations).toBeNull();
    expect(result.toolCalls).toEqual({
      ok: null,
      failed: null,
      total: null,
      distinctUsed: null,
    });
    expect(result.deliverables).toEqual({
      produced: null,
      missing: null,
      complete: null,
    });
    expect(result.requirements).toEqual({
      satisfied: null,
      outstanding: null,
      blocked: null,
      completionRatio: null,
    });
    expect(result.evidenceDeltaTotal).toBeNull();
    expect(result.interventionsCount).toBeNull();
    expect(result.artifacts).toEqual([]);
    expect(result.artifactCount).toBeNull();
    expect(result.efficiency).toEqual({
      totalBilledTokens: null,
      solvedTasks: null,
      btps: null,
      meanBilledTokens: null,
      estimatedCostUsd: null,
      prefixHashStable: null,
      offLedgerLlmCalls: null,
    });
    expect(result.missingSources).toEqual(["trace", "receipt", "ledger", "btps"]);
    expect(result.completeness).toBe("minimal");
  });

  it("infers failed outcome from receipt when trace is absent", () => {
    const result = deriveRunAssessment({
      runId: "run-receipt-only",
      receipt: { verdict: "failed" },
    });
    expect(result.outcome).toBe("failed");
    expect(result.missingSources).toEqual(["trace", "ledger", "btps"]);
  });

  it("keeps requirements.completionRatio null when denominator is zero", () => {
    const result = deriveRunAssessment({
      runId: "run-zero-reqs",
      ledger: {
        requirementsSatisfied: 0,
        requirementsOutstanding: 0,
        requirementsBlocked: 0,
      },
    });
    expect(result.requirements.completionRatio).toBeNull();
  });

  it("keeps btps null when totalBilledTokens is absent even if solvedTasks > 0", () => {
    const result = deriveRunAssessment({
      runId: "run-no-tokens",
      btps: { solvedTasks: 3 },
    });
    expect(result.efficiency.btps).toBeNull();
    expect(result.efficiency.solvedTasks).toBe(3);
  });

  it("projects verification cleanly for verified, errored, and skipped states", () => {
    const verified = deriveRunAssessment({
      runId: "run-v-ok",
      verification: {
        status: "verified",
        tier: "tier0",
        overallScore: 0.91,
        recommendation: "accept",
      },
    });
    expect(decodeAssessment(verified)).toEqual(verified);
    expect(verified.verification).toEqual({
      status: "verified",
      tier: "tier0",
      overallScore: 0.91,
      recommendation: "accept",
    });

    const errored = deriveRunAssessment({
      runId: "run-v-err",
      verification: {
        status: "errored",
        tier: "tier1",
        recommendation: "review",
        errorReason: "verifier exploded",
      },
    });
    expect(decodeAssessment(errored)).toEqual(errored);
    expect(errored.verification).toEqual({
      status: "errored",
      tier: "tier1",
      recommendation: "review",
      errorReason: "verifier exploded",
    });
    expect(errored.verification?.overallScore).toBeUndefined();

    const skipped = deriveRunAssessment({
      runId: "run-v-skip",
      verification: {
        status: "skipped",
        tier: "tier0",
      },
    });
    expect(decodeAssessment(skipped)).toEqual(skipped);
    expect(skipped.verification?.status).toBe("skipped");
  });
});

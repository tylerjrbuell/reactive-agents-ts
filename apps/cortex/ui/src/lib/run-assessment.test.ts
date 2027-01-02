import { describe, expect, it } from "bun:test";
import {
  assessmentBadgeView,
  extractRunStrategyTier,
  fetchRunAssessment,
  formatOptionalMetric,
  type RunAssessmentResult,
} from "./run-assessment.js";
import { skillGuardLabel, skillGuardStatusOf, skillGuardTone, skillGuardTooltip } from "./agent-skills.js";

function sampleResult(overrides: Partial<RunAssessmentResult> = {}): RunAssessmentResult {
  return {
    evaluated: true,
    strategy: "plan-execute-reflect",
    tierProfile: "mid",
    assessment: {
      schemaVersion: "c5-run-assessment.v1",
      runId: "run-1",
      assessedAt: null,
      outcome: "completed",
      receiptVerdict: "tool-grounded",
      receiptConfidence: 0.9,
      durationMs: 2200,
      iterations: 3,
      toolCalls: { ok: 2, failed: 0, total: 2, distinctUsed: 2 },
      deliverables: { produced: 1, missing: 0, complete: true },
      efficiency: {
        totalBilledTokens: 1200,
        solvedTasks: 1,
        btps: 1200,
        meanBilledTokens: null,
        estimatedCostUsd: 0.005,
        prefixHashStable: null,
        offLedgerLlmCalls: null,
      },
      missingSources: ["ledger"],
      completeness: "partial",
    },
    ...overrides,
  };
}

describe("run-assessment & SkillGuard UI helpers", () => {
  it("shows honest 'Not evaluated' fallback for legacy or null assessment", () => {
    expect(assessmentBadgeView(null)).toEqual({ label: "Not evaluated", tone: "neutral" });
    expect(assessmentBadgeView(sampleResult({ evaluated: false }))).toEqual({
      label: "Not evaluated",
      tone: "neutral",
    });
    expect(assessmentBadgeView(sampleResult())).toEqual({ label: "Tool-grounded", tone: "ok" });
  });

  it("reads Tool-backed only when the run's receipt shows a clean tool-backed run", () => {
    const base = sampleResult();
    const result = sampleResult({ assessment: { ...base.assessment, receiptVerdict: "partially-grounded" } });
    const receipt = {
      verdict: "partially-grounded",
      method: "heuristic",
      verifierVerdict: "pass",
      terminatedBy: "end_turn",
      toolCallStats: { ok: 1, failed: 0 },
    };
    expect(assessmentBadgeView(result)).toEqual({ label: "Partially grounded", tone: "warn" });
    expect(assessmentBadgeView(result, receipt)).toEqual({ label: "Tool-backed", tone: "neutral" });
    expect(assessmentBadgeView(result, { ...receipt, terminatedBy: "max_iterations" })).toEqual({
      label: "Partially grounded",
      tone: "warn",
    });
  });

  it("formats optional metrics with 'Not recorded' fallback", () => {
    expect(formatOptionalMetric(null)).toBe("Not recorded");
    expect(formatOptionalMetric(undefined)).toBe("Not recorded");
    expect(formatOptionalMetric(1450)).toBe("1,450");
  });

  it("extracts strategy and tierProfile from vitals and launchParams", () => {
    expect(
      extractRunStrategyTier({
        strategy: "reactive",
        switchedStrategy: "plan-execute-reflect",
        launchParams: { tierProfile: "local" },
      }),
    ).toEqual({
      strategy: "reactive",
      switchedStrategy: "plan-execute-reflect",
      tierProfile: "local",
    });

    expect(extractRunStrategyTier({ launchParams: null })).toEqual({
      strategy: null,
      switchedStrategy: null,
      tierProfile: null,
    });
  });

  it("fetches assessment from /api/runs/:runId/assessment and handles 404 gracefully", async () => {
    const okFetcher = (async () =>
      new Response(JSON.stringify(sampleResult()), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const res = await fetchRunAssessment("run-1", "http://localhost:4399", okFetcher);
    expect(res?.evaluated).toBe(true);
    expect(res?.assessment.receiptVerdict).toBe("tool-grounded");

    const notFoundFetcher = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    expect(await fetchRunAssessment("missing", "http://localhost:4399", notFoundFetcher)).toBeNull();
  });

  it("maps SkillGuard badge status, tone, label, and tooltip truthfully", () => {
    const blocked = {
      confidence: "trusted",
      evolutionMode: "auto",
      guard: {
        status: "blocked" as const,
        action: "block" as const,
        matchedRuleIds: ["SG-GATE-001"],
        findingCount: 1,
        rulesetVersion: "1.0.0",
      },
    };
    expect(skillGuardStatusOf(blocked)).toBe("blocked");
    expect(skillGuardTone("blocked")).toBe("bad");
    expect(skillGuardLabel("blocked")).toBe("Blocked");
    expect(skillGuardTooltip(blocked)).toContain("SG-GATE-001");

    expect(skillGuardStatusOf({ confidence: "trusted", evolutionMode: "locked" })).toBe("locked");
    expect(skillGuardStatusOf({ confidence: "trusted", evolutionMode: "auto" })).toBe("trusted");
    expect(skillGuardStatusOf({ confidence: "tentative", evolutionMode: "auto" })).toBe("tentative");
  });
});

// Run: bun test packages/diagnose/tests/verdict-severity.test.ts --timeout 15000
//
// A warn-only verdict (verified:false, severity warn) is verified with warnings:
// `rax-diagnose cause` on a successful run with such a runtime verdict reports no
// failure, and `replay` stats count no rejection. Real-shaped JSONL lines.
import { describe, it, expect } from "bun:test";
import { analyzeCause, attributeFailure, parseTrace, traceStats } from "@reactive-agents/trace";

const line = (o: Record<string, unknown>, seq: number): string =>
  JSON.stringify({ runId: "R", iter: 1, seq, timestamp: 1000 + seq, ...o });

const jsonl = (verdictExtra: Record<string, unknown>, checkExtra: Record<string, unknown>): string =>
  [
    line({ kind: "run-started", iter: -1, task: "what tools do you have?", model: "m", provider: "ollama", config: {} }, 0),
    line({
      kind: "verifier-verdict", action: "final-answer", terminal: true, source: "runtime", verified: false,
      summary: "output-not-fabricated-listed-entities", ...verdictExtra,
      checks: [{ name: "output-not-fabricated-listed-entities", passed: false, ...checkExtra }],
    }, 1),
    line({
      kind: "run-completed", iter: -1, status: "success", terminatedBy: "end_turn", totalTokens: 1, totalCostUsd: 0, durationMs: 1,
      outcome: { status: "completed", success: true, terminatedBy: "end_turn", provenance: "model-final", verdict: null, answerSatisfied: null },
    }, 2),
  ].join("\n") + "\n";

describe("diagnose reads verdict severity", () => {
  it("warn-only runtime verdict: no rejection counted, cause names no failed verification", () => {
    const t = parseTrace(jsonl({ severity: "warn" }, { severity: "warn" }));
    expect(traceStats(t).verifierRejections).toBe(0);
    expect(analyzeCause(t).cause).not.toBe("verifier-reject");
    expect(attributeFailure(t).verdict).toBe("not-failed");
  });
  it("reject-severity and old traces still count a rejection", () => {
    expect(traceStats(parseTrace(jsonl({ severity: "reject" }, { severity: "reject" }))).verifierRejections).toBe(1);
    expect(traceStats(parseTrace(jsonl({}, {}))).verifierRejections).toBe(1);
  });
});

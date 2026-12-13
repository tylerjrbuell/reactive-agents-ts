// Run: bun run repo test packages/eval/tests/ledger-dimensions.test.ts
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import {
  EvalService,
  EvalServiceLive,
  JudgeLLMService,
  LEDGER_DIMENSION_NAMES,
  projectContextEfficiencyRatio,
  projectLedgerDimensions,
  projectMemoryHygieneIndex,
  projectTrajectoryRecoveryRate,
  projectVerificationCostOverhead,
  scoreContextEfficiencyRatio,
  scoreMemoryHygieneIndex,
  scoreTrajectoryRecoveryRate,
  scoreVerificationCostOverhead,
  type EvalRunLedger,
  type EvalSuite,
  type SuiteAgentRunner,
} from "../src/index.js";

const CLEAN_LEDGER: EvalRunLedger = [
  { seq: 0, iteration: 0, kind: "requirement", requirementId: "answer", status: "declared" },
  { seq: 1, iteration: 1, kind: "tool-invocation", toolName: "file-read", args: { path: "a.ts" }, toolCallId: "tc-1" },
  { seq: 2, iteration: 1, kind: "tool-result", toolName: "file-read", toolCallId: "tc-1", success: true, preview: "contents of a.ts", storedKey: "_tool_result_1" },
  { seq: 3, iteration: 2, kind: "tool-invocation", toolName: "file-write", args: { path: "b.ts" }, toolCallId: "tc-2" },
  { seq: 4, iteration: 2, kind: "tool-result", toolName: "file-write", toolCallId: "tc-2", success: true, preview: "wrote b.ts" },
  { seq: 5, iteration: 2, kind: "artifact", path: "b.ts", op: "write", toolCallId: "tc-2" },
  { seq: 6, iteration: 3, kind: "claim", text: "2 files processed", value: 2, grounded: true },
  { seq: 7, iteration: 3, kind: "verdict", gate: "terminal", verified: true, terminatedBy: "final_answer", authorityClass: "deterministic" },
  { seq: 8, iteration: 3, kind: "requirement", requirementId: "answer", status: "satisfied" },
];

describe("RunLedger evaluation dimensions", () => {
  describe("Context Efficiency Ratio", () => {
    it("returns 1.0 with hasData=false on an empty ledger", () => {
      const proj = projectContextEfficiencyRatio([]);
      expect(proj.score.dimension).toBe("context-efficiency-ratio");
      expect(proj.score.score).toBe(1);
      expect(proj.breakdown.hasData).toBe(false);
      expect(proj.breakdown.contextUnits).toBe(0);
      expect(proj.breakdown.wasteUnits).toBe(0);
    }, 15000);

    it("returns 1.0 on a clean run with zero truncation, compaction, or redundant calls", () => {
      const proj = projectContextEfficiencyRatio(CLEAN_LEDGER);
      expect(proj.score.dimension).toBe("context-efficiency-ratio");
      expect(proj.score.score).toBe(1);
      expect(proj.breakdown.hasData).toBe(true);
      expect(proj.breakdown.contextUnits).toBe(2);
      expect(proj.breakdown.wasteUnits).toBe(0);
    }, 15000);

    it("penalizes dropped refs, truncated refs, duplicate gathers, no-shrink signals, and refused calls", () => {
      const noisyLedger: EvalRunLedger = [
        { seq: 0, iteration: 1, kind: "tool-invocation", toolName: "web-search", args: { q: "effect ts" }, toolCallId: "tc-1" },
        { seq: 1, iteration: 1, kind: "tool-result", toolName: "web-search", toolCallId: "tc-1", success: true, preview: "results...", storedKey: "res_1" },
        { seq: 2, iteration: 1, kind: "result-truncated", truncatedRefs: ["res_1"] },
        // Duplicate exact call + gather-dedup signal
        { seq: 3, iteration: 2, kind: "tool-invocation", toolName: "web-search", args: { q: "effect ts" }, toolCallId: "tc-2" },
        { seq: 4, iteration: 2, kind: "tool-result", toolName: "web-search", toolCallId: "tc-2", success: true, preview: "results...", storedKey: "res_2" },
        { seq: 5, iteration: 2, kind: "harness-signal", signal: "gather-dedup", detail: "duplicate web-search" },
        // Guard refusal + compaction drop + no-shrink
        { seq: 6, iteration: 3, kind: "tool-result", toolName: "shell-execute", success: false, preview: "refused", refused: true },
        { seq: 7, iteration: 3, kind: "compaction-marker", droppedRefs: ["res_1", "res_2"] },
        { seq: 8, iteration: 4, kind: "harness-signal", signal: "compaction-no-shrink" },
        { seq: 9, iteration: 4, kind: "skill-activated", name: "effect", sha256: "abc", source: "installed", via: "agent", tokens: 200 },
      ];

      const proj = projectContextEfficiencyRatio(noisyLedger);
      // contextUnits = 2 executed tool results + 1 skill activation = 3
      // wasteUnits = 2 droppedRefs + 1 truncatedRef + 1 redundantCall + 1 noShrink + 1 refusedOrGuard = 6
      // score = 3 / (3 + 6) = 1/3
      expect(proj.breakdown.contextUnits).toBe(3);
      expect(proj.breakdown.droppedRefCount).toBe(2);
      expect(proj.breakdown.truncatedRefCount).toBe(1);
      expect(proj.breakdown.redundantCallCount).toBe(1);
      expect(proj.breakdown.noShrinkCount).toBe(1);
      expect(proj.breakdown.refusedOrGuardCount).toBe(1);
      expect(proj.breakdown.wasteUnits).toBe(6);
      expect(proj.score.score).toBeCloseTo(3 / 9, 6);
    }, 15000);

    it("returns 0.0 (not NaN) when waste exists with zero productive context units", () => {
      const wasteOnly: EvalRunLedger = [
        { seq: 0, iteration: 1, kind: "tool-result", toolName: "shell-execute", success: false, preview: "blocked", harnessAuthored: true },
        { seq: 1, iteration: 1, kind: "compaction-marker", droppedRefs: ["r1"] },
      ];
      const proj = projectContextEfficiencyRatio(wasteOnly);
      expect(proj.score.score).toBe(0);
      expect(Number.isNaN(proj.score.score)).toBe(false);
      expect(proj.breakdown.hasData).toBe(true);
    }, 15000);

    it("Effect scorer returns matching DimensionScore", async () => {
      const score = await Effect.runPromise(scoreContextEfficiencyRatio({ ledger: CLEAN_LEDGER, caseId: "c1" }));
      expect(score.dimension).toBe("context-efficiency-ratio");
      expect(score.score).toBe(1);
      expect(score.details).toBeDefined();
    }, 15000);
  });

  describe("Verification Cost Overhead", () => {
    it("returns 1.0 with hasData=false on an empty ledger", () => {
      const proj = projectVerificationCostOverhead([]);
      expect(proj.score.dimension).toBe("verification-cost-overhead");
      expect(proj.score.score).toBe(1);
      expect(proj.breakdown.overheadRatio).toBe(0);
      expect(proj.breakdown.hasData).toBe(false);
    }, 15000);

    it("returns 1.0 on a clean run with a single passing terminal verdict", () => {
      const proj = projectVerificationCostOverhead(CLEAN_LEDGER);
      expect(proj.score.score).toBe(1);
      expect(proj.breakdown.overheadEntries).toBe(0);
      expect(proj.breakdown.verificationRetryEntries).toBe(0);
      expect(proj.breakdown.rejectedVerdicts).toBe(0);
      expect(proj.breakdown.hasData).toBe(true);
    }, 15000);

    it("accounts for verification-retry pass entries and rejected/extra verdicts without double-counting", () => {
      const retryLedger: EvalRunLedger = [
        { seq: 0, iteration: 1, kind: "tool-invocation", toolName: "file-read", toolCallId: "tc-1" },
        { seq: 1, iteration: 1, kind: "tool-result", toolName: "file-read", toolCallId: "tc-1", success: true, preview: "ok" },
        { seq: 2, iteration: 1, kind: "verdict", gate: "in-loop", verified: true }, // extra non-terminal verdict (overhead #1)
        { seq: 3, iteration: 2, kind: "verdict", gate: "terminal", verified: false, reason: "missing file" }, // rejected terminal (overhead #2)
        // Verification retry pass (overhead #3, #4, #5 — #5 is ALSO a rejected verdict, must not double-count!)
        { seq: 4, iteration: 3, pass: "verification-retry", kind: "tool-invocation", toolName: "file-write", toolCallId: "tc-2" },
        { seq: 5, iteration: 3, pass: "verification-retry", kind: "tool-result", toolName: "file-write", toolCallId: "tc-2", success: true, preview: "wrote" },
        { seq: 6, iteration: 3, pass: "verification-retry", kind: "verdict", gate: "terminal", verified: false, reason: "still missing" },
        // Final passing terminal verdict (on primary pass — the 1 baseline terminal verdict)
        { seq: 7, iteration: 4, kind: "verdict", gate: "terminal", verified: true, terminatedBy: "final_answer" },
      ];

      const proj = projectVerificationCostOverhead(retryLedger);
      // Total entries = 8
      // Overhead entry seqs: {2, 3, 4, 5, 6} = 5 entries
      // overheadRatio = 5/8 = 0.625, score = 1 - 0.625 = 0.375
      expect(proj.breakdown.totalEntries).toBe(8);
      expect(proj.breakdown.overheadEntries).toBe(5);
      expect(proj.breakdown.verificationRetryEntries).toBe(3);
      expect(proj.breakdown.rejectedVerdicts).toBe(2);
      expect(proj.breakdown.overheadRatio).toBeCloseTo(5 / 8, 6);
      expect(proj.score.score).toBeCloseTo(3 / 8, 6);
    }, 15000);

    it("returns 0.0 when every entry is verification overhead", () => {
      const failOnly: EvalRunLedger = [
        { seq: 0, iteration: 1, kind: "verdict", gate: "terminal", verified: false },
        { seq: 1, iteration: 2, kind: "verdict", gate: "terminal", verified: false },
      ];
      const proj = projectVerificationCostOverhead(failOnly);
      expect(proj.breakdown.overheadRatio).toBe(1);
      expect(proj.score.score).toBe(0);
    }, 15000);

    it("Effect scorer returns matching DimensionScore", async () => {
      const score = await Effect.runPromise(scoreVerificationCostOverhead({ ledger: CLEAN_LEDGER }));
      expect(score.dimension).toBe("verification-cost-overhead");
      expect(score.score).toBe(1);
    }, 15000);
  });

  describe("Trajectory Recovery Rate", () => {
    it("returns 1.0 with hasData=false when no disruptions occur", () => {
      const emptyProj = projectTrajectoryRecoveryRate([]);
      expect(emptyProj.score.dimension).toBe("trajectory-recovery-rate");
      expect(emptyProj.score.score).toBe(1);
      expect(emptyProj.breakdown.disruptions).toBe(0);
      expect(emptyProj.breakdown.hasData).toBe(false);

      const cleanProj = projectTrajectoryRecoveryRate(CLEAN_LEDGER);
      expect(cleanProj.score.score).toBe(1);
      expect(cleanProj.breakdown.disruptions).toBe(0);
      expect(cleanProj.breakdown.hasData).toBe(false);
    }, 15000);

    it("credits recovery across tool failures, blocked requirements, handoffs, and rejected verdicts", () => {
      const partialRecoveryLedger: EvalRunLedger = [
        // 1. Failed tool -> recovered by same tool succeeding later
        { seq: 0, iteration: 1, kind: "tool-result", toolName: "http-get", success: false, preview: "503 timeout" },
        { seq: 1, iteration: 2, kind: "tool-result", toolName: "http-get", success: true, preview: "200 OK" },
        // 2. Blocked requirement -> recovered when later satisfied
        { seq: 2, iteration: 2, kind: "requirement", requirementId: "req-report", status: "blocked", reason: "missing input" },
        { seq: 3, iteration: 3, kind: "requirement", requirementId: "req-report", status: "satisfied" },
        // 3. Handoff -> recovered by later successful tool call
        { seq: 4, iteration: 3, kind: "handoff", from: "reactive", to: "plan-execute", summary: "switching" },
        { seq: 5, iteration: 4, kind: "tool-result", toolName: "file-write", success: true, preview: "done" },
        // 4. Rejected terminal verdict -> NOT recovered (no later verified verdict)
        { seq: 6, iteration: 5, kind: "verdict", gate: "terminal", verified: false, reason: "still incomplete" },
      ];

      const proj = projectTrajectoryRecoveryRate(partialRecoveryLedger);
      expect(proj.breakdown.disruptions).toBe(4);
      expect(proj.breakdown.recovered).toBe(3);
      expect(proj.breakdown.unrecovered).toBe(1);
      expect(proj.breakdown.hasData).toBe(true);
      expect(proj.score.score).toBeCloseTo(0.75, 6);
    }, 15000);

    it("returns 0.0 when all disruptions remain unrecovered", () => {
      const failedLedger: EvalRunLedger = [
        { seq: 0, iteration: 1, kind: "tool-result", toolName: "file-read", success: false, preview: "ENOENT" },
        { seq: 1, iteration: 2, kind: "verdict", gate: "terminal", verified: false, reason: "failed" },
      ];
      const proj = projectTrajectoryRecoveryRate(failedLedger);
      expect(proj.breakdown.disruptions).toBe(2);
      expect(proj.breakdown.recovered).toBe(0);
      expect(proj.score.score).toBe(0);
    }, 15000);

    it("Effect scorer returns matching DimensionScore", async () => {
      const score = await Effect.runPromise(scoreTrajectoryRecoveryRate({ ledger: CLEAN_LEDGER }));
      expect(score.dimension).toBe("trajectory-recovery-rate");
      expect(score.score).toBe(1);
    }, 15000);
  });

  describe("Memory Hygiene Index", () => {
    it("returns 1.0 with hasData=false when no memory, grounding, or ref events exist", () => {
      const proj = projectMemoryHygieneIndex([]);
      expect(proj.score.dimension).toBe("memory-hygiene-index");
      expect(proj.score.score).toBe(1);
      expect(proj.breakdown.totalChecks).toBe(0);
      expect(proj.breakdown.hasData).toBe(false);
    }, 15000);

    it("returns 1.0 when claims are grounded, memory ops succeed cleanly, and dropped refs are resolvable", () => {
      const cleanMemoryLedger: EvalRunLedger = [
        { seq: 0, iteration: 1, kind: "tool-invocation", toolName: "file-read", args: { path: "notes.md" }, toolCallId: "tc-1" },
        { seq: 1, iteration: 1, kind: "tool-result", toolName: "file-read", toolCallId: "tc-1", success: true, preview: "notes", storedKey: "_tool_result_1" },
        { seq: 2, iteration: 2, kind: "tool-invocation", toolName: "memory-store", args: { key: "k1", value: "v1" }, toolCallId: "tc-2" },
        { seq: 3, iteration: 2, kind: "tool-result", toolName: "memory-store", toolCallId: "tc-2", success: true, preview: "stored" },
        { seq: 4, iteration: 3, kind: "compaction-marker", droppedRefs: ["_tool_result_1"] },
        { seq: 5, iteration: 3, kind: "claim", text: "revenue was 42", value: 42, grounded: true },
      ];
      const proj = projectMemoryHygieneIndex(cleanMemoryLedger);
      expect(proj.breakdown.groundedClaims).toBe(1);
      expect(proj.breakdown.ungroundedClaims).toBe(0);
      expect(proj.breakdown.cleanMemoryOps).toBe(1);
      expect(proj.breakdown.failedMemoryOps).toBe(0);
      expect(proj.breakdown.duplicateMemoryWrites).toBe(0);
      expect(proj.breakdown.resolvableDroppedRefs).toBe(1);
      expect(proj.breakdown.unresolvableDroppedRefs).toBe(0);
      expect(proj.breakdown.totalChecks).toBe(3);
      expect(proj.score.score).toBe(1);
    }, 15000);

    it("penalizes ungrounded claims, duplicate memory writes, failed memory ops, and unresolvable dropped refs", () => {
      const dirtyMemoryLedger: EvalRunLedger = [
        // 1 grounded, 1 ungrounded, 1 undefined (ignored)
        { seq: 0, iteration: 1, kind: "claim", text: "real metric 10", value: 10, grounded: true },
        { seq: 1, iteration: 1, kind: "claim", text: "hallucinated 99", value: 99, grounded: false },
        { seq: 2, iteration: 1, kind: "claim", text: "unchecked claim" },
        // Duplicate memory-store writes
        { seq: 3, iteration: 2, kind: "tool-invocation", toolName: "memory-store", args: { key: "k", val: 1 }, toolCallId: "m1" },
        { seq: 4, iteration: 2, kind: "tool-result", toolName: "memory-store", toolCallId: "m1", success: true, preview: "ok" },
        { seq: 5, iteration: 3, kind: "tool-invocation", toolName: "memory-store", args: { key: "k", val: 1 }, toolCallId: "m2" },
        { seq: 6, iteration: 3, kind: "tool-result", toolName: "memory-store", toolCallId: "m2", success: true, preview: "ok" },
        // Failed memory-recall
        { seq: 7, iteration: 4, kind: "tool-invocation", toolName: "memory-recall", args: { key: "missing" }, toolCallId: "m3" },
        { seq: 8, iteration: 4, kind: "tool-result", toolName: "memory-recall", toolCallId: "m3", success: false, preview: "not found" },
        // Unresolvable dropped ref
        { seq: 9, iteration: 5, kind: "compaction-marker", droppedRefs: ["orphan_ref"] },
      ];
      const proj = projectMemoryHygieneIndex(dirtyMemoryLedger);
      // clean: 1 groundedClaim + 1 cleanMemoryOp (first unique write) = 2
      // violations: 1 ungroundedClaim + 1 duplicateMemoryWrite + 1 failedMemoryOp + 1 unresolvableDroppedRef = 4
      // total = 6, score = 2/6 = 1/3
      expect(proj.breakdown.groundedClaims).toBe(1);
      expect(proj.breakdown.ungroundedClaims).toBe(1);
      expect(proj.breakdown.cleanMemoryOps).toBe(1);
      expect(proj.breakdown.duplicateMemoryWrites).toBe(1);
      expect(proj.breakdown.failedMemoryOps).toBe(1);
      expect(proj.breakdown.unresolvableDroppedRefs).toBe(1);
      expect(proj.breakdown.totalChecks).toBe(6);
      expect(proj.score.score).toBeCloseTo(2 / 6, 6);
    }, 15000);

    it("Effect scorer returns matching DimensionScore", async () => {
      const score = await Effect.runPromise(scoreMemoryHygieneIndex({ ledger: CLEAN_LEDGER }));
      expect(score.dimension).toBe("memory-hygiene-index");
      expect(score.score).toBe(1);
    }, 15000);
  });

  describe("projectLedgerDimensions & EvalService integration", () => {
    it("projects all 4 dimensions together without mutating the input ledger", () => {
      const snapshot = JSON.stringify(CLEAN_LEDGER);
      const projected = projectLedgerDimensions(CLEAN_LEDGER);
      expect(projected.scores).toHaveLength(4);
      expect(projected.scores.map((s) => s.dimension)).toEqual([...LEDGER_DIMENSION_NAMES]);
      for (const s of projected.scores) {
        expect(s.score).toBeGreaterThanOrEqual(0);
        expect(s.score).toBeLessThanOrEqual(1);
      }
      expect(JSON.stringify(CLEAN_LEDGER)).toBe(snapshot);
    }, 15000);

    it("EvalService scores all 4 RunLedger dimensions deterministically with zero JudgeLLMService calls", async () => {
      let judgeCalls = 0;
      const countingJudgeLayer = Layer.succeed(JudgeLLMService, {
        complete: () => {
          judgeCalls += 1;
          return Effect.succeed({
            content: "0.5",
            stopReason: "end_turn" as const,
            model: "judge-test",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 },
          });
        },
      });
      const evalLayer = EvalServiceLive.pipe(Layer.provide(countingJudgeLayer));

      const suite: EvalSuite = {
        id: "ledger-dims-suite",
        name: "Ledger Dimensions Suite",
        description: "Deterministic projection over RunLedger",
        cases: [{ id: "c-1", name: "Clean run", input: "Do work" }],
        dimensions: [...LEDGER_DIMENSION_NAMES],
      };

      const runner: SuiteAgentRunner = () =>
        Effect.succeed({
          actualOutput: "Done.",
          runLedger: CLEAN_LEDGER,
          metrics: { latencyMs: 40, costUsd: 0.001, tokensUsed: 120, stepsExecuted: 3 },
        });

      const run = await Effect.gen(function* () {
        const svc = yield* EvalService;
        return yield* svc.runSuite(suite, "agent-v1", runner);
      }).pipe(Effect.provide(evalLayer), Effect.runPromise);

      expect(judgeCalls).toBe(0);
      expect(run.results).toHaveLength(1);
      expect(run.results[0]!.scores).toHaveLength(4);
      expect(run.summary.dimensionAverages["context-efficiency-ratio"]).toBe(1);
      expect(run.summary.dimensionAverages["verification-cost-overhead"]).toBe(1);
      expect(run.summary.dimensionAverages["trajectory-recovery-rate"]).toBe(1);
      expect(run.summary.dimensionAverages["memory-hygiene-index"]).toBe(1);
    }, 15000);
  });
});

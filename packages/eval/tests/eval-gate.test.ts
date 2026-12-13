// Run: bun run repo test packages/eval/tests/eval-gate.test.ts
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  DEFAULT_BYO_GATE_POLICY,
  DEFAULT_LIFT_POLICY,
  decideGateExitCode,
  emptyGateLedger,
  evalRunsToGateReport,
  evaluateLiftGate,
  formatGateJson,
  formatGateLedger,
  formatGateReceipt,
  isEvalGateReportLike,
  isEvalRunLike,
  loadGateLedger,
  parseEvalRunJson,
  recordGateOutcome,
  saveGateLedger,
  type EvalGateCell,
  type EvalGateReport,
  type EvalRun,
} from "../src/index.js";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ra-eval-gate-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeEvalRun(
  agentConfig: string,
  cases: ReadonlyArray<{
    readonly caseId: string;
    readonly accuracy: number;
    readonly tokensUsed: number;
    readonly contextEfficiency?: number;
    readonly verdict?: "pass" | "fail" | "inconclusive";
  }>,
  suiteId = "byo-suite",
): EvalRun {
  const results = cases.map((c) => {
    const scores = [
      { dimension: "accuracy", score: c.accuracy },
      ...(c.contextEfficiency !== undefined
        ? [{ dimension: "context-efficiency-ratio", score: c.contextEfficiency }]
        : []),
    ];
    const overallScore = scores.reduce((sum, s) => sum + s.score, 0) / scores.length;
    return {
      caseId: c.caseId,
      timestamp: new Date("2026-12-12T00:00:00.000Z"),
      agentConfig,
      scores,
      overallScore,
      actualOutput: `output for ${c.caseId}`,
      latencyMs: 50,
      costUsd: 0.001,
      tokensUsed: c.tokensUsed,
      stepsExecuted: 2,
      passed: c.verdict ? c.verdict === "pass" : overallScore >= 0.7,
      ...(c.verdict !== undefined ? { verdict: c.verdict } : {}),
    };
  });

  const decided = results.filter((r) => r.verdict !== "inconclusive");
  const avgScore =
    decided.length > 0 ? decided.reduce((s, r) => s + r.overallScore, 0) / decided.length : 0;
  const accuracyAvg =
    decided.length > 0
      ? decided.reduce((s, r) => s + (r.scores.find((d) => d.dimension === "accuracy")?.score ?? 0), 0) /
        decided.length
      : 0;

  return {
    id: crypto.randomUUID(),
    suiteId,
    timestamp: new Date("2026-12-12T00:00:00.000Z"),
    agentConfig,
    results,
    summary: {
      totalCases: results.length,
      passed: decided.filter((r) => r.passed).length,
      failed: decided.filter((r) => !r.passed).length,
      avgScore,
      avgLatencyMs: 50,
      totalCostUsd: 0.001 * results.length,
      dimensionAverages: { accuracy: accuracyAvg },
    },
  };
}

function makeCell(
  taskId: string,
  tier: string,
  variantId: string,
  scores: readonly number[],
  opts?: {
    readonly meanTokens?: number;
    readonly meanBilledTokens?: number;
    readonly meanCacheReadTokens?: number;
    readonly inconclusive?: string;
  },
): EvalGateCell {
  const meanScore = scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  const tokens = opts?.meanTokens ?? 1000;
  return {
    taskId,
    modelVariantId: tier,
    variantId,
    runs: scores.map((s, idx) => ({
      runIndex: idx,
      dimensions: [{ dimension: "accuracy", score: s }],
      tokensUsed: tokens,
      ...(opts?.meanBilledTokens !== undefined ? { billedTokens: opts.meanBilledTokens } : {}),
      ...(opts?.meanCacheReadTokens !== undefined ? { cacheReadTokens: opts.meanCacheReadTokens } : {}),
      durationMs: 100,
      status: "pass" as const,
    })),
    meanScores: [{ dimension: "accuracy", score: meanScore }],
    variance: 0,
    meanTokens: tokens,
    ...(opts?.meanBilledTokens !== undefined ? { meanBilledTokens: opts.meanBilledTokens } : {}),
    ...(opts?.meanCacheReadTokens !== undefined ? { meanCacheReadTokens: opts.meanCacheReadTokens } : {}),
    ...(opts?.inconclusive !== undefined ? { inconclusive: opts.inconclusive } : {}),
  };
}

describe("C4 unified EvalGateReport, evaluateLiftGate, receipts, and ledger", () => {
  describe("EvalRun adapter & JSON parsing", () => {
    it("adapts baseline and candidate EvalRuns into one EvalGateReport and pools repeated runs", () => {
      const base1 = makeEvalRun("v1", [
        { caseId: "t1", accuracy: 0.6, tokensUsed: 100 },
        { caseId: "t2", accuracy: 0.8, tokensUsed: 200 },
      ]);
      const base2 = makeEvalRun("v1", [
        { caseId: "t1", accuracy: 0.8, tokensUsed: 120 },
        { caseId: "t2", accuracy: 0.8, tokensUsed: 180 },
      ]);
      const cand1 = makeEvalRun("v2", [
        { caseId: "t1", accuracy: 0.9, tokensUsed: 110 },
        { caseId: "t2", accuracy: 0.9, tokensUsed: 190 },
      ]);

      const report = evalRunsToGateReport([base1, base2, cand1]);
      expect(report.schemaVersion).toBe(1);
      expect(report.suiteId).toBe("byo-suite");
      expect(isEvalGateReportLike(report)).toBe(true);
      expect(isEvalRunLike(base1)).toBe(true);
      expect(isEvalRunLike(report)).toBe(false);

      const t1Base = report.taskReports.find((c) => c.taskId === "t1" && c.variantId === "v1");
      expect(t1Base?.runs).toHaveLength(2);
      expect(t1Base?.meanTokens).toBeCloseTo(110, 6);
      expect(t1Base?.meanScores.find((d) => d.dimension === "accuracy")?.score).toBeCloseTo(0.7, 6);
      expect(t1Base?.meanScores.find((d) => d.dimension === "overall")?.score).toBeCloseTo(0.7, 6);
    }, 15000);

    it("parseEvalRunJson decodes serialized EvalRun with ISO timestamp and fails with EvalError on invalid JSON", async () => {
      const run = makeEvalRun("v1", [{ caseId: "c1", accuracy: 0.9, tokensUsed: 50 }]);
      const serialized = JSON.parse(JSON.stringify(run)) as unknown;
      const decoded = await Effect.runPromise(parseEvalRunJson(serialized));
      expect(decoded.suiteId).toBe("byo-suite");
      expect(decoded.timestamp).toBeInstanceOf(Date);
      expect(decoded.results[0]!.timestamp).toBeInstanceOf(Date);

      const err = await parseEvalRunJson({ notAnEvalRun: true }).pipe(Effect.flip, Effect.runPromise);
      expect(err._tag).toBe("EvalError");
    }, 15000);
  });

  describe("evaluateLiftGate", () => {
    it("emits default-on when candidate clears lift, billed token leg, significance, and minTiers", () => {
      const tasks = ["t1", "t2", "t3", "t4", "t5", "t6"];
      const tiers = ["local:qwen3:8b", "frontier:claude-haiku"];
      const report: EvalGateReport = {
        schemaVersion: 1,
        suiteId: "s1",
        taskReports: tiers.flatMap((tier) =>
          tasks.flatMap((task) => [
            makeCell(task, tier, "base", [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], { meanTokens: 1000 }),
            makeCell(task, tier, "cand", [1, 1, 1, 1, 1, 1, 1, 1, 1, 1], { meanTokens: 1050 }),
          ]),
        ),
      };

      const verdict = evaluateLiftGate(report, "base", "cand", DEFAULT_LIFT_POLICY);
      expect(verdict.decision).toBe("default-on");
      expect(verdict.partial).toBe(false);
      expect(verdict.aggregate.tiersCovered).toBe(2);
      expect(verdict.aggregate.liftPp).toBeCloseTo(100, 6);
      expect(verdict.aggregate.billedTokenOverheadPct).toBeCloseTo(5, 6);
      expect(decideGateExitCode(verdict)).toBe(0);
    }, 15000);

    it("emits reject and exit code 1 when candidate regresses on a BYO EvalRun pair", () => {
      const base = makeEvalRun("v1", [
        { caseId: "c1", accuracy: 0.9, tokensUsed: 100 },
        { caseId: "c2", accuracy: 0.9, tokensUsed: 100 },
        { caseId: "c3", accuracy: 0.85, tokensUsed: 100 },
      ]);
      const cand = makeEvalRun("v2", [
        { caseId: "c1", accuracy: 0.5, tokensUsed: 100 },
        { caseId: "c2", accuracy: 0.55, tokensUsed: 100 },
        { caseId: "c3", accuracy: 0.6, tokensUsed: 100 },
      ]);
      const report = evalRunsToGateReport([base, cand]);
      const verdict = evaluateLiftGate(report, "v1", "v2", DEFAULT_BYO_GATE_POLICY);
      expect(verdict.decision).toBe("reject");
      expect(verdict.aggregate.liftPp).toBeLessThan(-20);
      expect(decideGateExitCode(verdict)).toBe(1);
    }, 15000);

    it("evaluates one of the 4 new RunLedger dimensions as the gate metric", () => {
      const base = makeEvalRun("v1", [
        { caseId: "c1", accuracy: 0.8, tokensUsed: 100, contextEfficiency: 0.5 },
        { caseId: "c2", accuracy: 0.8, tokensUsed: 100, contextEfficiency: 0.5 },
      ]);
      const cand = makeEvalRun("v2", [
        { caseId: "c1", accuracy: 0.8, tokensUsed: 100, contextEfficiency: 0.9 },
        { caseId: "c2", accuracy: 0.8, tokensUsed: 100, contextEfficiency: 0.9 },
      ]);
      const report = evalRunsToGateReport([base, cand]);
      const verdict = evaluateLiftGate(report, "v1", "v2", {
        ...DEFAULT_BYO_GATE_POLICY,
        metric: "context-efficiency-ratio",
        minLiftPp: 10,
      });
      expect(verdict.decision).toBe("default-on");
      expect(verdict.aggregate.liftPp).toBeCloseTo(40, 6);
    }, 15000);

    it("honors billed vs raw token leg and token-free local tiers", () => {
      const tasks = ["t1", "t2", "t3", "t4", "t5", "t6"];
      const report: EvalGateReport = {
        schemaVersion: 1,
        taskReports: tasks.flatMap((task) => [
          makeCell(task, "claude-haiku", "base", Array(10).fill(0), {
            meanTokens: 1000,
            meanBilledTokens: 1000,
            meanCacheReadTokens: 0,
          }),
          makeCell(task, "claude-haiku", "cand", Array(10).fill(1), {
            meanTokens: 1300, // +30% raw
            meanBilledTokens: 950, // -5% billed (cache hit!)
            meanCacheReadTokens: 350,
          }),
        ]),
      };

      const billed = evaluateLiftGate(report, "base", "cand", {
        ...DEFAULT_LIFT_POLICY,
        minTiers: 1,
        tokenLeg: "billed",
      });
      expect(billed.decision).toBe("default-on");

      const raw = evaluateLiftGate(report, "base", "cand", {
        ...DEFAULT_LIFT_POLICY,
        minTiers: 1,
        tokenLeg: "raw",
      });
      expect(raw.decision).toBe("opt-in");

      const rawTokenFree = evaluateLiftGate(
        report,
        "base",
        "cand",
        { ...DEFAULT_LIFT_POLICY, minTiers: 1, tokenLeg: "raw" },
        { isTokenFreeTier: (tier) => tier === "claude-haiku" },
      );
      expect(rawTokenFree.decision).toBe("default-on");
    }, 15000);

    it("reports underpowered, inconclusive partial blocks, and unpairedTaskIds honestly", () => {
      const underpoweredReport: EvalGateReport = {
        schemaVersion: 1,
        taskReports: [
          makeCell("t1", "m1", "base", [0]),
          makeCell("t1", "m1", "cand", [1]),
          makeCell("only-in-base", "m1", "base", [1]),
        ],
      };
      const u = evaluateLiftGate(underpoweredReport, "base", "cand", DEFAULT_LIFT_POLICY);
      expect(u.decision).toBe("underpowered");
      expect(u.perTier[0]!.unpairedTaskIds).toEqual(["only-in-base"]);

      const inconclusiveReport: EvalGateReport = {
        schemaVersion: 1,
        taskReports: [
          makeCell("t1", "m1", "base", [0, 0, 0, 0, 0]),
          makeCell("t1", "m1", "cand", [1, 1, 1, 1, 1], { inconclusive: "judge-outage" }),
        ],
      };
      const p = evaluateLiftGate(inconclusiveReport, "base", "cand", {
        ...DEFAULT_LIFT_POLICY,
        minTiers: 1,
      });
      expect(p.partial).toBe(true);
      expect(p.decision).toBe("opt-in");
    }, 15000);
  });

  describe("receipt, JSON output, and ledger", () => {
    it("formats human-readable receipt and structured JSON output cleanly", () => {
      const base = makeEvalRun("v1", [{ caseId: "c1", accuracy: 0.7, tokensUsed: 100 }]);
      const cand = makeEvalRun("v2", [{ caseId: "c1", accuracy: 0.9, tokensUsed: 105 }]);
      const verdict = evaluateLiftGate(
        evalRunsToGateReport([base, cand]),
        "v1",
        "v2",
        DEFAULT_BYO_GATE_POLICY,
      );

      const receipt = formatGateReceipt(verdict, DEFAULT_BYO_GATE_POLICY);
      expect(receipt).toContain("LIFT GATE · v2 vs v1");
      expect(receipt).toContain("AGGREGATE");
      expect(receipt).toContain("DECISION:");

      const jsonText = formatGateJson(verdict, DEFAULT_BYO_GATE_POLICY, 0);
      const parsed = JSON.parse(jsonText) as {
        schemaVersion: number;
        passed: boolean;
        exitCode: number;
        verdict: { decision: string };
      };
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.passed).toBe(true);
      expect(parsed.exitCode).toBe(0);
      expect(parsed.verdict.decision).toBe(verdict.decision);
    }, 15000);

    it("records outcomes to ImprovementLedger and round-trips to disk", async () => {
      const dir = makeTempDir();
      const ledgerPath = join(dir, "improvement-ledger.json");
      const base = makeEvalRun("v1", [{ caseId: "c1", accuracy: 0.7, tokensUsed: 100 }]);
      const cand = makeEvalRun("v2", [{ caseId: "c1", accuracy: 0.95, tokensUsed: 100 }]);
      const verdict = evaluateLiftGate(
        evalRunsToGateReport([base, cand]),
        "v1",
        "v2",
        DEFAULT_BYO_GATE_POLICY,
      );

      const updated = recordGateOutcome(emptyGateLedger(), {
        id: "entry-1",
        createdAt: "2026-12-12T00:00:00.000Z",
        weakness: "low accuracy on suite",
        hypothesis: "improved prompt",
        metric: DEFAULT_BYO_GATE_POLICY.metric,
        verdict,
        tokenLeg: DEFAULT_BYO_GATE_POLICY.tokenLeg,
      });

      expect(updated.entries).toHaveLength(1);
      expect(updated.entries[0]!.status).toBe("adopted");
      expect(updated.entries[0]!.regressionBaseline).toBeDefined();
      expect(formatGateLedger(updated)).toContain("v2 vs v1");

      await Effect.runPromise(saveGateLedger(ledgerPath, updated));
      const reloaded = await Effect.runPromise(loadGateLedger(ledgerPath));
      expect(reloaded.entries).toHaveLength(1);
      expect(reloaded.entries[0]!.id).toBe("entry-1");

      // Zero activations records VOID
      const voidLedger = recordGateOutcome(emptyGateLedger(), {
        id: "entry-void",
        createdAt: "2026-12-12T00:00:00.000Z",
        weakness: "unused flag",
        hypothesis: "flag on",
        metric: DEFAULT_BYO_GATE_POLICY.metric,
        verdict,
        activations: 0,
      });
      expect(voidLedger.entries[0]!.status).toBe("void");
      expect(voidLedger.entries[0]!.regressionBaseline).toBeUndefined();
    }, 15000);
  });
});

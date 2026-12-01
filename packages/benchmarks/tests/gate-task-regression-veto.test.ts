// Run: bun run repo test packages/benchmarks/tests/gate-task-regression-veto.test.ts
//
// Finding F2 of the D1 tool-schema-allocator A/B (d796d6f86): csf-update went
// 10/10 -> 0/10 on gpt-4o-mini and 4/5 -> 0/5 on qwen3:4b, and the gate said
// OPT-IN because tier means diluted the collapse. The per-task veto (rule:
// DEFAULT_TASK_REGRESSION_ALPHA in src/gate/types.ts) must REJECT and name the task.

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionReport, TaskVariantReport } from "../src/types.js";
import { evaluateLiftGate } from "../src/gate/gate.js";
import { formatGateReceipt } from "../src/gate/receipt.js";
import { gateOptionsFor, modelsOfReport } from "../src/gate/options.js";
import {
  DEFAULT_LIFT_POLICY,
  DEFAULT_TASK_REGRESSION_MIN_RUNS,
} from "../src/gate/types.js";

/** A cell of `n` runs, the first `solved` scoring accuracy 1, the rest 0. */
function cell(taskId: string, modelVariantId: string, variantId: string, n: number, solved: number): TaskVariantReport {
  const runs = Array.from({ length: n }, (_, i) => {
    const score = i < solved ? 1 : 0;
    return {
      runIndex: i,
      dimensions: [{ dimension: "accuracy" as const, score }],
      tokensUsed: 1000,
      billedTokens: 1000,
      durationMs: 10,
      status: score === 1 ? ("pass" as const) : ("fail" as const),
      output: "",
    };
  });
  const rate = n === 0 ? 0 : solved / n;
  return {
    taskId,
    modelVariantId,
    variantId,
    variantLabel: variantId,
    runs,
    meanScores: [{ dimension: "accuracy", score: rate }],
    variance: 0,
    meanTokens: 1000,
    meanBilledTokens: 1000,
    meanCacheReadTokens: 0,
    meanDurationMs: 10,
    passRate: rate,
    solveRate: rate,
  } as TaskVariantReport;
}

function report(taskReports: TaskVariantReport[]): SessionReport {
  return {
    generatedAt: "2026-12-01T00:00:00Z",
    runs: [],
    sessionId: "veto",
    sessionVersion: "1",
    gitSha: "testsha",
    taskReports,
    reproducibility: { judgeModelSha: "j", judgeCodeSha: "c", runId: "r", replayCommand: "x" },
  };
}

/**
 * Two tiers x six tasks. On tier A one task drops `baseSolved/n -> candSolved/n`;
 * another task gains the same amount, so the tier mean is FLAT. Everything
 * else is saturated in both arms.
 */
function diluted(n: number, baseSolved: number, candSolved = 0): SessionReport {
  const cells: TaskVariantReport[] = [];
  for (const tier of ["tier-a", "tier-b"]) {
    for (const task of ["t1", "t2", "t3", "t4", "collapse", "gain"]) {
      const collapse = tier === "tier-a" && task === "collapse";
      const gain = tier === "tier-a" && task === "gain";
      const drop = baseSolved - candSolved;
      cells.push(cell(task, tier, "base", n, collapse ? baseSolved : gain ? n - drop : n));
      cells.push(cell(task, tier, "cand", n, collapse ? candSolved : n));
    }
  }
  return report(cells);
}

describe("per-task regression veto", () => {
  it("rejects a flat-mean candidate whose single task collapses 10/10 -> 0/10, naming the task", () => {
    const v = evaluateLiftGate(diluted(10, 10), "base", "cand");
    const a = v.perTier.find((t) => t.tier === "tier-a");
    expect(a?.liftPp).toBeCloseTo(0, 6); // the mean really is flat
    expect(v.decision).toBe("reject");
    expect(a?.regresses).toBe(true);
    expect(a?.passes).toBe(false);
    expect(a?.taskRegressions?.map((x) => x.taskId)).toEqual(["collapse"]);
    expect(v.rationale).toContain("collapse on tier-a");
    expect(formatGateReceipt(v)).toContain("TASK REGRESSION VETO collapse");
    // The untouched tier carries no veto field at all.
    expect(v.perTier.find((t) => t.tier === "tier-b")?.taskRegressions).toBeUndefined();
  });

  it("stays silent below the minimum n even on a total collapse (n=4: 4/4 -> 0/4)", () => {
    expect(DEFAULT_TASK_REGRESSION_MIN_RUNS).toBe(5);
    const v = evaluateLiftGate(diluted(4, 4), "base", "cand");
    expect(v.perTier.every((t) => t.taskRegressions === undefined)).toBe(true);
    expect(v.decision).not.toBe("reject");
  });

  it("does not veto a drop that is not significant after Holm (10 runs: 7/10 -> 4/10)", () => {
    const v = evaluateLiftGate(diluted(10, 7, 4), "base", "cand");
    expect(v.perTier.every((t) => t.taskRegressions === undefined)).toBe(true);
  });

  it("does not veto a significant drop smaller than the drop floor", () => {
    // 10/10 -> 0/10 is a 100pp drop at Fisher p < 0.001; a 101pp floor must hold it back.
    const v = evaluateLiftGate(diluted(10, 10), "base", "cand", {
      ...DEFAULT_LIFT_POLICY,
      minTaskRegressionDropPp: 101,
    });
    expect(v.perTier.every((t) => t.taskRegressions === undefined)).toBe(true);
  });

  it("re-gates the real D1 A/B session report to REJECT naming csf-update", () => {
    const path = join(
      import.meta.dir,
      "../../../wiki/Research/Harness-Reports/2026-12-01-tool-schema-allocator-ablation/session-report.json",
    );
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    const r = raw as SessionReport;
    const v = evaluateLiftGate(r, "alloc-off", "alloc-on", DEFAULT_LIFT_POLICY, gateOptionsFor(modelsOfReport(raw)));
    expect(v.decision).toBe("reject");
    const mini = v.perTier.find((t) => t.tier === "gpt-4o-mini");
    expect(mini?.taskRegressions?.map((x) => x.taskId)).toEqual(["csf-update"]);
    expect(v.rationale).toContain("csf-update on gpt-4o-mini");
  });
});

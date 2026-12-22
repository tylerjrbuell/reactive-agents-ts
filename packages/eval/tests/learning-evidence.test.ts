// Run: bun run repo test packages/eval/tests/learning-evidence.test.ts
//
// RSI report P1: a learner is judged on three separate numbers (target repair,
// related-failure transfer, held-out net change) against a matched arm (same
// search/retry budget, no failure traces or learned artifacts). The block reads
// evidence only: it never changes a gate decision, and without a learningSplit
// every gate output stays byte-identical to the pre-P1 output.
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Schema } from "effect";
import {
  DEFAULT_LIFT_POLICY,
  EvalGateLedgerSchema,
  EvalGateReportSchema,
  ImprovementEntrySchema,
  LearningEvidenceSchema,
  emptyGateLedger,
  evaluateLearningEvidence,
  evaluateLiftGate,
  formatGateJson,
  formatGateReceipt,
  formatLearningEvidence,
  recordGateOutcome,
  type EvalGateCell,
  type EvalGateReport,
  type LearningEvidence,
  type LearningSplit,
  type LiftPolicy,
} from "../src/gate/index.js";
import * as gateEntry from "../src/gate/index.js";
import * as packageEntry from "../src/index.js";
import type {
  LearningEvidence as RootLearningEvidence,
  LearningEvidenceMissing as RootLearningEvidenceMissing,
  LearningRole as RootLearningRole,
  LearningSplit as RootLearningSplit,
  LearningSplitRead as RootLearningSplitRead,
  MatchedArm as RootMatchedArm,
} from "../src/index.js";

// ─── Package entry ────────────────────────────────────────────────────────────

describe("@reactive-agents/eval root entry", () => {
  // package.json has no ./gate subpath, so consumers (the benchmarks package) reach
  // these only through the root index.
  const VALUE_NAMES = [
    "evaluateLearningEvidence",
    "formatLearningEvidence",
    "LearningRoleSchema",
    "MatchedArmSchema",
    "LearningSplitSchema",
    "LearningSplitReadSchema",
    "LearningEvidenceMissingSchema",
    "LearningEvidenceSchema",
  ] as const;

  it("re-exports every learning-evidence value from the gate module (same reference)", () => {
    const root: Record<string, unknown> = packageEntry;
    const gate: Record<string, unknown> = gateEntry;
    for (const name of VALUE_NAMES) {
      expect(root[name]).toBeDefined();
      expect(root[name]).toBe(gate[name]);
    }
  });

  it("re-exports every learning-evidence type (checked by the package typecheck)", () => {
    const role: RootLearningRole = "held-out";
    const missing: RootLearningEvidenceMissing = "matched-arm";
    const arm: RootMatchedArm = MATCHED;
    const split: RootLearningSplit = splitWith(arm);
    const evidence: RootLearningEvidence = evaluateLearningEvidence(
      happyReport(),
      "base",
      "cand",
      split,
      NO_NOISE,
    );
    const read: RootLearningSplitRead = evidence.heldOutNetChange;
    expect(read.role).toBe(role);
    expect(missing).toBe("matched-arm");
  });
});

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function cell(
  taskId: string,
  tier: string,
  variantId: string,
  score: number,
  billed = 100,
  runs = 3,
): EvalGateCell {
  return {
    taskId,
    modelVariantId: tier,
    variantId,
    runs: Array.from({ length: runs }, (_, i) => ({
      runIndex: i,
      dimensions: [{ dimension: "accuracy", score }],
      tokensUsed: billed,
      billedTokens: billed,
      durationMs: 10,
      status: score >= 0.5 ? ("pass" as const) : ("fail" as const),
    })),
    meanScores: [{ dimension: "accuracy", score }],
    variance: 0,
    meanTokens: billed,
    meanBilledTokens: billed,
  };
}

const TIERS = ["tier-a", "tier-b"] as const;

/** Same score on every task of a role and every tier, so lifts are exact. */
function roleCells(
  taskIds: readonly string[],
  scores: { readonly base: number; readonly cand: number; readonly matched?: number },
): EvalGateCell[] {
  const out: EvalGateCell[] = [];
  for (const tier of TIERS) {
    for (const id of taskIds) {
      out.push(cell(id, tier, "base", scores.base, 100));
      out.push(cell(id, tier, "cand", scores.cand, 110));
      if (scores.matched !== undefined) out.push(cell(id, tier, "matched", scores.matched, 90));
    }
  }
  return out;
}

const NO_NOISE: LiftPolicy = { ...DEFAULT_LIFT_POLICY, significanceK: 0, promotionSignificanceK: 0 };

const BUDGET = "maxIterations=10,retries=2";

function splitWith(matched: LearningSplit["matchedArm"] | undefined, roles?: LearningSplit["taskRoles"]): LearningSplit {
  return {
    taskRoles: roles ?? {
      t1: "target",
      t2: "target",
      r1: "related",
      r2: "related",
      h1: "held-out",
      h2: "held-out",
    },
    candidateBudget: BUDGET,
    ...(matched !== undefined ? { matchedArm: matched } : {}),
    source: "wiki/Research/prereg/learner-split.md",
  };
}

const MATCHED = {
  variantId: "matched",
  budget: BUDGET,
  noFailureTraces: true as const,
  noLearnedArtifacts: true as const,
};

/**
 * target: base .2 → cand .8 (+60), matched .5 (+30) → share 50%.
 * related: base .4 → cand .5 (+10), matched .6 (+20) → share 200% (raw, not clipped).
 * held-out: base .6 → cand .5 (-10, harm), matched .6 (0) → share null (gain <= 0).
 * x1 has no role: it counts in the normal gate only.
 */
function happyReport(withMatched = true): EvalGateReport {
  return {
    taskReports: [
      ...roleCells(["t1", "t2"], { base: 0.2, cand: 0.8, ...(withMatched ? { matched: 0.5 } : {}) }),
      ...roleCells(["r1", "r2"], { base: 0.4, cand: 0.5, ...(withMatched ? { matched: 0.6 } : {}) }),
      ...roleCells(["h1", "h2"], { base: 0.6, cand: 0.5, ...(withMatched ? { matched: 0.6 } : {}) }),
      ...roleCells(["x1"], { base: 0.1, cand: 0.9 }),
    ],
  };
}

// ─── 1. Happy path ────────────────────────────────────────────────────────────

describe("evaluateLearningEvidence: happy path", () => {
  const ev = evaluateLearningEvidence(happyReport(), "base", "cand", splitWith(MATCHED), NO_NOISE);

  it("is complete with three measured reads and the declared source", () => {
    expect(ev.complete).toBe(true);
    expect(ev.missing).toEqual([]);
    expect(ev.source).toBe("wiki/Research/prereg/learner-split.md");
    expect(ev.targetRepair.measured).toBe(true);
    expect(ev.relatedTransfer.measured).toBe(true);
    expect(ev.heldOutNetChange.measured).toBe(true);
    expect(ev.targetRepair.role).toBe("target");
    expect(ev.relatedTransfer.role).toBe("related");
    expect(ev.heldOutNetChange.role).toBe("held-out");
  });

  it("lists only the role's paired tasks, sorted, and ignores tasks without a role", () => {
    expect(ev.targetRepair.taskIds).toEqual(["t1", "t2"]);
    expect(ev.relatedTransfer.taskIds).toEqual(["r1", "r2"]);
    expect(ev.heldOutNetChange.taskIds).toEqual(["h1", "h2"]);
    expect(ev.targetRepair.perTier.map((t) => t.tier)).toEqual(["tier-a", "tier-b"]);
  });

  it("reports target repair with a raw matched share and learning-attributable gain", () => {
    expect(ev.targetRepair.liftPp).toBeCloseTo(60, 6);
    expect(ev.targetRepair.matchedLiftPp).toBeCloseTo(30, 6);
    expect(ev.targetRepair.matchedSharePct).toBeCloseTo(50, 6);
    expect(ev.targetRepair.learningAttributablePp).toBeCloseTo(30, 6);
    expect(ev.targetRepair.stdErrPp).not.toBeNull();
    expect(ev.targetRepair.matchedShareReason).toBeUndefined();
  });

  it("does not clip a matched share above 100%", () => {
    expect(ev.relatedTransfer.liftPp).toBeCloseTo(10, 6);
    expect(ev.relatedTransfer.matchedLiftPp).toBeCloseTo(20, 6);
    expect(ev.relatedTransfer.matchedSharePct).toBeCloseTo(200, 6);
    expect(ev.relatedTransfer.learningAttributablePp).toBeCloseTo(-10, 6);
  });

  it("pools stdErr as sqrt(sum tier stdErr^2) / nTiers", () => {
    const tiers = ev.targetRepair.perTier;
    const expected = Math.sqrt(tiers.reduce((a, t) => a + t.stdErrPp ** 2, 0)) / tiers.length;
    expect(ev.targetRepair.stdErrPp).toBeCloseTo(expected, 9);
  });

  it("reports the matched arm and its observed billed-token ratio", () => {
    expect(ev.matchedArm.variantId).toBe("matched");
    expect(ev.matchedArm.budgetMatched).toBe(true);
    expect(ev.matchedArm.billedTokenRatio).toBeCloseTo(90 / 110, 9);
  });

  it("is deterministic", () => {
    const again = evaluateLearningEvidence(happyReport(), "base", "cand", splitWith(MATCHED), NO_NOISE);
    expect(JSON.stringify(again)).toBe(JSON.stringify(ev));
  });

  it("decodes against LearningEvidenceSchema", () => {
    expect(Schema.is(LearningEvidenceSchema)(ev)).toBe(true);
  });
});

// ─── 2. Missing matched arm ───────────────────────────────────────────────────

describe("evaluateLearningEvidence: no matched arm", () => {
  const ev = evaluateLearningEvidence(happyReport(false), "base", "cand", splitWith(undefined), NO_NOISE);

  it("is incomplete and names the missing matched arm", () => {
    expect(ev.complete).toBe(false);
    expect(ev.missing).toEqual(["matched-arm"]);
    expect(ev.matchedArm).toEqual({ variantId: null, budgetMatched: false, billedTokenRatio: null });
  });

  it("nulls every share with reason 'no matched arm'", () => {
    for (const read of [ev.targetRepair, ev.relatedTransfer, ev.heldOutNetChange]) {
      expect(read.measured).toBe(true);
      expect(read.matchedLiftPp).toBeNull();
      expect(read.matchedSharePct).toBeNull();
      expect(read.learningAttributablePp).toBeNull();
      expect(read.matchedShareReason).toBe("no matched arm");
    }
  });
});

// ─── 3. Budget mismatch ───────────────────────────────────────────────────────

describe("evaluateLearningEvidence: matched-arm budget mismatch", () => {
  const ev = evaluateLearningEvidence(
    happyReport(),
    "base",
    "cand",
    splitWith({ ...MATCHED, budget: "maxIterations=5,retries=0" }),
    NO_NOISE,
  );

  it("is incomplete with matched-arm-budget missing and budgetMatched false", () => {
    expect(ev.complete).toBe(false);
    expect(ev.missing).toEqual(["matched-arm-budget"]);
    expect(ev.matchedArm.variantId).toBe("matched");
    expect(ev.matchedArm.budgetMatched).toBe(false);
  });
});

// ─── 3b. Declared matched arm with no data ───────────────────────────────────

describe("evaluateLearningEvidence: declared matched arm without cells", () => {
  const ghost = { ...MATCHED, variantId: "ghost" };
  const report: EvalGateReport = { ...happyReport(), learningSplit: splitWith(ghost) };

  it("counts as missing, so the evidence is incomplete", () => {
    const ev = evaluateLearningEvidence(report, "base", "cand", splitWith(ghost), NO_NOISE);
    expect(ev.complete).toBe(false);
    expect(ev.missing).toEqual(["matched-arm"]);
    expect(ev.matchedArm.variantId).toBe("ghost");
    expect(ev.matchedArm.billedTokenRatio).toBeNull();
    expect(ev.targetRepair.matchedShareReason).toBe(
      "matched arm does not cover the same tasks and tiers",
    );
  });

  it("is never adopted or pinned in the ledger", () => {
    const verdict = evaluateLiftGate(report, "base", "cand", NO_NOISE);
    expect(verdict.decision).toBe("default-on");
    const entry = recordGateOutcome(emptyGateLedger(), { ...ENTRY_META, verdict }).entries[0]!;
    expect(entry.status).toBe("inconclusive");
    expect(entry.regressionBaseline).toBeUndefined();
  });

  it("partial coverage (one read uncovered) also counts as missing", () => {
    const partial: EvalGateReport = {
      taskReports: [
        ...roleCells(["t1"], { base: 0.2, cand: 0.8 }),
        cell("t1", "tier-a", "matched", 0.5, 90),
        ...roleCells(["r1"], { base: 0.4, cand: 0.5, matched: 0.6 }),
        ...roleCells(["h1"], { base: 0.6, cand: 0.5, matched: 0.6 }),
      ],
    };
    const ev = evaluateLearningEvidence(
      partial,
      "base",
      "cand",
      splitWith(MATCHED, { t1: "target", r1: "related", h1: "held-out" }),
      NO_NOISE,
    );
    expect(ev.complete).toBe(false);
    expect(ev.missing).toEqual(["matched-arm"]);
  });
});

// ─── 4. Role not measured ─────────────────────────────────────────────────────

describe("evaluateLearningEvidence: a role is not measured", () => {
  it("role with no tasks: measured false, reason set, nulls (never 0)", () => {
    const ev = evaluateLearningEvidence(
      happyReport(),
      "base",
      "cand",
      splitWith(MATCHED, { t1: "target", t2: "target", r1: "related", r2: "related" }),
      NO_NOISE,
    );
    const h = ev.heldOutNetChange;
    expect(h.measured).toBe(false);
    expect(h.notMeasuredReason).toBe("no tasks with role held-out in the report");
    expect(h.taskIds).toEqual([]);
    expect(h.liftPp).toBeNull();
    expect(h.stdErrPp).toBeNull();
    expect(h.matchedLiftPp).toBeNull();
    expect(h.matchedSharePct).toBeNull();
    expect(h.learningAttributablePp).toBeNull();
    expect(h.matchedShareReason).toBe("not measured");
    expect(h.perTier).toEqual([]);
    expect(ev.complete).toBe(false);
    expect(ev.missing).toEqual(["held-out-net-change"]);
  });

  it("role tasks with no candidate cells: measured false with a pairing reason", () => {
    const report: EvalGateReport = {
      taskReports: [
        ...roleCells(["t1"], { base: 0.2, cand: 0.8, matched: 0.5 }),
        ...roleCells(["r1"], { base: 0.4, cand: 0.5, matched: 0.6 }),
        ...TIERS.map((tier) => cell("h1", tier, "base", 0.6)),
      ],
    };
    const ev = evaluateLearningEvidence(
      report,
      "base",
      "cand",
      splitWith(MATCHED, { t1: "target", r1: "related", h1: "held-out" }),
      NO_NOISE,
    );
    expect(ev.heldOutNetChange.measured).toBe(false);
    expect(ev.heldOutNetChange.notMeasuredReason).toBe(
      "no held-out task has both baseline and candidate cells",
    );
    expect(ev.heldOutNetChange.liftPp).toBeNull();
    expect(ev.missing).toEqual(["held-out-net-change"]);
  });

  it("every tier inconclusive: measured false with an inconclusive reason", () => {
    const report: EvalGateReport = {
      taskReports: [
        ...roleCells(["t1"], { base: 0.2, cand: 0.8, matched: 0.5 }).map((c) => ({
          ...c,
          inconclusive: { reason: "judge abstained" },
        })),
        ...roleCells(["r1"], { base: 0.4, cand: 0.5, matched: 0.6 }),
        ...roleCells(["h1"], { base: 0.6, cand: 0.5, matched: 0.6 }),
      ],
    };
    const ev = evaluateLearningEvidence(
      report,
      "base",
      "cand",
      splitWith(MATCHED, { t1: "target", r1: "related", h1: "held-out" }),
      NO_NOISE,
    );
    expect(ev.targetRepair.measured).toBe(false);
    expect(ev.targetRepair.notMeasuredReason).toBe("every tier is inconclusive for target tasks");
    expect(ev.targetRepair.liftPp).toBeNull();
    expect(ev.targetRepair.perTier.length).toBe(2);
    expect(ev.missing).toEqual(["target-repair"]);
  });

  it("matched arm missing on a tier the candidate measured: matched lift null, not partial", () => {
    const report: EvalGateReport = {
      taskReports: [
        ...roleCells(["t1"], { base: 0.2, cand: 0.8 }),
        cell("t1", "tier-a", "matched", 0.5, 90),
        ...roleCells(["r1"], { base: 0.4, cand: 0.5, matched: 0.6 }),
        ...roleCells(["h1"], { base: 0.6, cand: 0.5, matched: 0.6 }),
      ],
    };
    const ev = evaluateLearningEvidence(
      report,
      "base",
      "cand",
      splitWith(MATCHED, { t1: "target", r1: "related", h1: "held-out" }),
      NO_NOISE,
    );
    expect(ev.targetRepair.measured).toBe(true);
    expect(ev.targetRepair.matchedLiftPp).toBeNull();
    expect(ev.targetRepair.matchedSharePct).toBeNull();
    expect(ev.targetRepair.learningAttributablePp).toBeNull();
    expect(ev.targetRepair.matchedShareReason).toBe(
      "matched arm does not cover the same tasks and tiers",
    );
  });
});

// ─── 5. Share null reasons + negative held-out ───────────────────────────────

describe("evaluateLearningEvidence: share null reasons", () => {
  it("candidate gain <= 0 nulls the share; negative held-out change stays negative", () => {
    const ev = evaluateLearningEvidence(happyReport(), "base", "cand", splitWith(MATCHED), NO_NOISE);
    const h = ev.heldOutNetChange;
    expect(h.liftPp).toBeCloseTo(-10, 6);
    expect(h.liftPp ?? 0).toBeLessThan(0);
    expect(h.matchedLiftPp).toBeCloseTo(0, 6);
    expect(h.matchedSharePct).toBeNull();
    expect(h.matchedShareReason).toBe("candidate gain <= 0");
    expect(h.learningAttributablePp).toBeCloseTo(-10, 6);
  });

  it("candidate gain within noise nulls the share when significanceK > 0", () => {
    const report: EvalGateReport = {
      taskReports: [
        ...roleCells(["t1", "t2"], { base: 0.5, cand: 0.6, matched: 0.55 }),
        ...roleCells(["r1", "r2"], { base: 0.4, cand: 0.5, matched: 0.6 }),
        ...roleCells(["h1", "h2"], { base: 0.6, cand: 0.5, matched: 0.6 }),
      ],
    };
    const policy: LiftPolicy = { ...DEFAULT_LIFT_POLICY, significanceK: 1 };
    const ev = evaluateLearningEvidence(report, "base", "cand", splitWith(MATCHED), policy);
    const t = ev.targetRepair;
    expect(t.liftPp).toBeCloseTo(10, 6);
    expect(Math.abs(t.liftPp ?? 0)).toBeLessThanOrEqual(policy.significanceK * (t.stdErrPp ?? 0));
    expect(t.matchedSharePct).toBeNull();
    expect(t.matchedShareReason).toBe(
      "candidate gain within noise (|lift| <= significanceK*stdErr)",
    );
    expect(t.matchedLiftPp).toBeCloseTo(5, 6);
  });

  it("significanceK 0 disables the noise rule (only <= 0 applies)", () => {
    const report: EvalGateReport = {
      taskReports: [
        ...roleCells(["t1", "t2"], { base: 0.5, cand: 0.6, matched: 0.55 }),
      ],
    };
    const ev = evaluateLearningEvidence(
      report,
      "base",
      "cand",
      splitWith(MATCHED, { t1: "target", t2: "target" }),
      NO_NOISE,
    );
    expect(ev.targetRepair.matchedSharePct).toBeCloseTo(50, 6);
  });
});

// ─── 5b. Role billed-token overhead ───────────────────────────────────────────

/** Mean billed overhead over a read's conclusive tiers (the evaluateLiftGate aggregate rule). */
function conclusiveBilledMean(read: LearningEvidence["targetRepair"]): number {
  const conclusive = read.perTier.filter((t) => !t.inconclusive);
  return conclusive.reduce((a, t) => a + t.billedTokenOverheadPct, 0) / conclusive.length;
}

describe("evaluateLearningEvidence: role billed-token overhead", () => {
  // target: tier-a cand billed 110 (+10%), tier-b 130 (+30%) → mean +20%.
  // tier-c is inconclusive at 300 (+200%) and must not enter the mean.
  const targetCells: EvalGateCell[] = [];
  for (const id of ["t1", "t2"]) {
    targetCells.push(cell(id, "tier-a", "base", 0.2, 100), cell(id, "tier-a", "cand", 0.8, 110));
    targetCells.push(cell(id, "tier-b", "base", 0.2, 100), cell(id, "tier-b", "cand", 0.8, 130));
    for (const c of [cell(id, "tier-c", "base", 0.2, 100), cell(id, "tier-c", "cand", 0.8, 300)]) {
      targetCells.push({ ...c, inconclusive: { reason: "judge abstained" } });
    }
  }
  const report: EvalGateReport = {
    taskReports: [
      ...targetCells,
      ...roleCells(["r1"], { base: 0.4, cand: 0.5 }),
    ],
  };
  const ev = evaluateLearningEvidence(
    report,
    "base",
    "cand",
    splitWith(undefined, { t1: "target", t2: "target", r1: "related", h1: "held-out" }),
    NO_NOISE,
  );

  it("a measured role carries the mean billed overhead over its conclusive tiers", () => {
    expect(ev.targetRepair.measured).toBe(true);
    expect(ev.targetRepair.perTier.map((t) => t.tier)).toEqual(["tier-a", "tier-b", "tier-c"]);
    expect(ev.targetRepair.perTier.find((t) => t.tier === "tier-c")?.inconclusive).toBe(true);
    expect(ev.targetRepair.billedTokenOverheadPct).toBeCloseTo(20, 9);
    expect(ev.targetRepair.billedTokenOverheadPct).toBeCloseTo(conclusiveBilledMean(ev.targetRepair), 9);
    expect(ev.relatedTransfer.billedTokenOverheadPct).toBeCloseTo(10, 9);
  });

  it("matches the lift gate's aggregate rule when one role covers the whole report", () => {
    const only: EvalGateReport = { taskReports: targetCells };
    const roleEv = evaluateLearningEvidence(
      only,
      "base",
      "cand",
      splitWith(undefined, { t1: "target", t2: "target" }),
      NO_NOISE,
    );
    const verdict = evaluateLiftGate(only, "base", "cand", NO_NOISE);
    expect(roleEv.targetRepair.billedTokenOverheadPct).toBeCloseTo(
      verdict.aggregate.billedTokenOverheadPct,
      9,
    );
  });

  it("a not-measured role has billedTokenOverheadPct null (never 0, never absent)", () => {
    expect(ev.heldOutNetChange.measured).toBe(false);
    expect("billedTokenOverheadPct" in ev.heldOutNetChange).toBe(true);
    expect(ev.heldOutNetChange.billedTokenOverheadPct).toBeNull();

    const allInconclusive = evaluateLearningEvidence(
      { taskReports: targetCells.filter((c) => c.modelVariantId === "tier-c") },
      "base",
      "cand",
      splitWith(undefined, { t1: "target", t2: "target" }),
      NO_NOISE,
    );
    expect(allInconclusive.targetRepair.notMeasuredReason).toBe(
      "every tier is inconclusive for target tasks",
    );
    expect(allInconclusive.targetRepair.billedTokenOverheadPct).toBeNull();
  });

  it("the happy path carries it on every read and still decodes", () => {
    const happy = evaluateLearningEvidence(happyReport(), "base", "cand", splitWith(MATCHED), NO_NOISE);
    for (const read of [happy.targetRepair, happy.relatedTransfer, happy.heldOutNetChange]) {
      expect(read.billedTokenOverheadPct).toBeCloseTo(10, 9);
    }
    expect(Schema.is(LearningEvidenceSchema)(happy)).toBe(true);
  });

  it("a read written before the field existed (key absent) still decodes", () => {
    const happy = evaluateLearningEvidence(happyReport(), "base", "cand", splitWith(MATCHED), NO_NOISE);
    const { billedTokenOverheadPct: _dropped, ...legacy } = happy.targetRepair;
    const decoded = Schema.decodeUnknownEither(LearningEvidenceSchema)({ ...happy, targetRepair: legacy });
    expect(decoded._tag).toBe("Right");
  });

  it("the receipt prints the billed column on measured rows only", () => {
    const happy = evaluateLearningEvidence(happyReport(), "base", "cand", splitWith(MATCHED), NO_NOISE);
    const lines = formatLearningEvidence(happy);
    const target = lines.find((l) => l.includes("target repair"))!;
    const se = happy.targetRepair.stdErrPp!.toFixed(1);
    expect(target).toBe(
      `    ${"target repair".padEnd(21)} ${`+60.0pp ± ${se}`.padEnd(17)} ${"matched +30.0pp".padEnd(16)} ` +
        `${"share 50%".padEnd(10)}   learning +30.0pp  billed +10.0%`,
    );
    const roleLines = formatLearningEvidence(ev);
    expect(roleLines.find((l) => l.includes("target repair"))).toContain("learning n/a      billed +20.0%");
    expect(roleLines.find((l) => l.includes("held-out net change"))).toBe(
      `    ${"held-out net change".padEnd(21)} not measured (no tasks with role held-out in the report)`,
    );
  });

  it("a measured read without the field prints billed n/a", () => {
    const happy = evaluateLearningEvidence(happyReport(), "base", "cand", splitWith(MATCHED), NO_NOISE);
    const { billedTokenOverheadPct: _dropped, ...legacy } = happy.targetRepair;
    const lines = formatLearningEvidence({ ...happy, targetRepair: legacy });
    expect(lines.find((l) => l.includes("target repair"))).toMatch(/learning \+30\.0pp  billed n\/a$/);
    const nulled = formatLearningEvidence({
      ...happy,
      targetRepair: { ...happy.targetRepair, billedTokenOverheadPct: null },
    });
    expect(nulled.find((l) => l.includes("target repair"))).toMatch(/billed n\/a$/);
  });
});

// ─── 6. Schema attestation ────────────────────────────────────────────────────

describe("LearningSplit schema", () => {
  const decode = Schema.decodeUnknownEither(EvalGateReportSchema);
  const reportWith = (matchedArm: Record<string, unknown>): unknown => ({
    taskReports: [],
    learningSplit: { taskRoles: { t1: "target" }, candidateBudget: BUDGET, matchedArm },
  });

  it("accepts a matched arm that attests no failure traces and no learned artifacts", () => {
    expect(decode(reportWith({ ...MATCHED }))._tag).toBe("Right");
  });

  it("rejects noLearnedArtifacts: false", () => {
    expect(decode(reportWith({ ...MATCHED, noLearnedArtifacts: false }))._tag).toBe("Left");
  });

  it("rejects noFailureTraces: false", () => {
    expect(decode(reportWith({ ...MATCHED, noFailureTraces: false }))._tag).toBe("Left");
  });

  it("rejects an unknown task role", () => {
    const bad = { taskReports: [], learningSplit: { taskRoles: { t1: "seen" }, candidateBudget: BUDGET } };
    expect(decode(bad)._tag).toBe("Left");
  });
});

// ─── 7. Byte-identical regression without a split ─────────────────────────────

/** Report and expected outputs captured from the pre-P1 code (2026-12-17). */
const REGRESSION_REPORT: EvalGateReport = {
  taskReports: [
    cell("t1", "tier-a", "base", 0.4),
    cell("t1", "tier-a", "cand", 0.8, 110),
    cell("t2", "tier-a", "base", 0.5),
    cell("t2", "tier-a", "cand", 0.7, 105),
    cell("t1", "tier-b", "base", 0.3),
    cell("t1", "tier-b", "cand", 0.6, 108),
    cell("t2", "tier-b", "base", 0.6),
    cell("t2", "tier-b", "cand", 0.9, 102),
  ],
};

const PRE_P1_RECEIPT = [
  "LIFT GATE · cand vs base · metric=accuracy",
  "  tier                 base    cand      lift       tok  verdict",
  "  tier-a               45.0    75.0   +30.0pp     +7.5%  PASS",
  "    · tokens raw +7.5% | billed +7.5% (scored: billed) | billed x1.07/run | cacheHit 0.0%",
  "    · t1                        +40.0pp ± 39.3pp",
  "    · t2                        +20.0pp ± 40.2pp",
  "  tier-b               45.0    75.0   +30.0pp     +5.0%  PASS",
  "    · tokens raw +5.0% | billed +5.0% (scored: billed) | billed x1.05/run | cacheHit 0.0%",
  "    · t1                        +30.0pp ± 40.1pp",
  "    · t2                        +30.0pp ± 38.2pp",
  "  AGGREGATE  30.0pp · 6.3% billed tok · tiers=2",
  "  DECISION: DEFAULT-ON — DEFAULT-ON · 2 tier(s) · 30.0pp lift · 6.3% billed tok — clears >=3pp & <=15% on all tiers",
].join("\n");

/** sha256 of the pre-P1 `formatGateJson(verdict, NO_NOISE, 0)` output (2454 chars). */
const PRE_P1_JSON_SHA256 = "f988d84fa1e114519bcb874fb93ca2fc1680a3db8ec7b553a11903459e107c89";

const PRE_P1_ENTRY =
  '{"id":"e1","createdAt":"2026-12-17T00:00:00.000Z","weakness":"w","hypothesis":"h",' +
  '"baselineVariantId":"base","candidateVariantId":"cand","decision":"default-on","liftPp":30,' +
  '"tokenOverheadPct":6.25,"rationale":"DEFAULT-ON · 2 tier(s) · 30.0pp lift · 6.3% billed tok — clears >=3pp & <=15% on all tiers",' +
  '"regressionBaseline":{"metric":"accuracy","baselineVariantId":"base","candidateVariantId":"cand",' +
  '"liftPp":30,"tokenOverheadPct":6.25,"tiersCovered":2,"pinnedAt":"2026-12-17T00:00:00.000Z"},"status":"adopted"}';

const ENTRY_META = {
  id: "e1",
  createdAt: "2026-12-17T00:00:00.000Z",
  weakness: "w",
  hypothesis: "h",
  metric: "accuracy",
} as const;

describe("byte-identical without learningSplit", () => {
  const verdict = evaluateLiftGate(REGRESSION_REPORT, "base", "cand", NO_NOISE);

  it("carries no learningEvidence key at all", () => {
    expect("learningEvidence" in verdict).toBe(false);
  });

  it("formatGateReceipt is unchanged", () => {
    expect(formatGateReceipt(verdict, NO_NOISE)).toBe(PRE_P1_RECEIPT);
  });

  it("formatGateJson is unchanged", () => {
    const json = formatGateJson(verdict, NO_NOISE, 0);
    expect(json.length).toBe(2454);
    expect(createHash("sha256").update(json).digest("hex")).toBe(PRE_P1_JSON_SHA256);
  });

  it("recordGateOutcome entry is unchanged", () => {
    const entry = recordGateOutcome(emptyGateLedger(), { ...ENTRY_META, verdict }).entries[0];
    expect("learningEvidence" in (entry ?? {})).toBe(false);
    expect(JSON.stringify(entry)).toBe(PRE_P1_ENTRY);
  });
});

// ─── Wiring: evaluateLiftGate + receipt + JSON ────────────────────────────────

describe("evaluateLiftGate with learningSplit", () => {
  const plain = happyReport();
  const withSplit: EvalGateReport = { ...plain, learningSplit: splitWith(MATCHED) };
  const before = evaluateLiftGate(plain, "base", "cand", NO_NOISE);
  const after = evaluateLiftGate(withSplit, "base", "cand", NO_NOISE);

  it("attaches learningEvidence equal to evaluateLearningEvidence", () => {
    expect(after.learningEvidence).toEqual(
      evaluateLearningEvidence(plain, "base", "cand", splitWith(MATCHED), NO_NOISE),
    );
  });

  it("never changes the decision, tiers, aggregate or rationale", () => {
    expect(after.decision).toBe(before.decision);
    expect(after.perTier).toEqual(before.perTier);
    expect(after.aggregate).toEqual(before.aggregate);
    expect(after.rationale).toBe(before.rationale);
    expect(after.partial).toBe(before.partial);
  });

  it("appends a LEARNING EVIDENCE section after DECISION", () => {
    const plainReceipt = formatGateReceipt(before, NO_NOISE);
    const receipt = formatGateReceipt(after, NO_NOISE);
    expect(receipt.startsWith(`${plainReceipt}\n`)).toBe(true);
    const tail = receipt.slice(plainReceipt.length + 1);
    expect(tail).toContain("LEARNING EVIDENCE · complete · source=wiki/Research/prereg/learner-split.md");
    expect(tail).toContain("target repair");
    expect(tail).toContain("+60.0pp");
    expect(tail).toContain("share 50%");
    expect(tail).toContain("share 200%");
    expect(tail).toContain("related transfer");
    expect(tail).toContain("held-out net change");
    expect(tail).toContain("-10.0pp");
    expect(tail).toContain("candidate gain <= 0");
    expect(tail).toContain("matched arm: matched · budget matched yes · billed x0.82");
    expect(tail).toContain("No lift claim: this block reads evidence; the DECISION above is unchanged.");
    expect(tail).toBe(formatLearningEvidence(after.learningEvidence!).join("\n"));
  });

  it("formats an incomplete block with its missing items, undeclared source and unmeasured reason", () => {
    const ev = evaluateLearningEvidence(
      happyReport(false),
      "base",
      "cand",
      { taskRoles: { t1: "target", r1: "related" }, candidateBudget: BUDGET },
      NO_NOISE,
    );
    const text = formatLearningEvidence(ev).join("\n");
    expect(text).toContain(
      "LEARNING EVIDENCE · INCOMPLETE (missing: held-out-net-change, matched-arm) · source=undeclared",
    );
    expect(text).toContain("not measured (no tasks with role held-out in the report)");
    expect(text).toContain("matched arm: none · budget matched no · billed n/a");
  });

  it("formatGateJson carries the block", () => {
    const parsed = JSON.parse(formatGateJson(after, NO_NOISE, 0)) as {
      verdict: { learningEvidence?: LearningEvidence };
    };
    expect(parsed.verdict.learningEvidence?.complete).toBe(true);
  });
});

// ─── 8. Ledger ────────────────────────────────────────────────────────────────

describe("recordGateOutcome with learning evidence", () => {
  it("incomplete evidence on default-on books inconclusive and never pins", () => {
    const report: EvalGateReport = { ...happyReport(false), learningSplit: splitWith(undefined) };
    const verdict = evaluateLiftGate(report, "base", "cand", NO_NOISE);
    expect(verdict.decision).toBe("default-on");
    expect(verdict.learningEvidence?.complete).toBe(false);
    const entry = recordGateOutcome(emptyGateLedger(), { ...ENTRY_META, verdict }).entries[0]!;
    expect(entry.status).toBe("inconclusive");
    expect(entry.decision).toBe("default-on");
    expect(entry.regressionBaseline).toBeUndefined();
    expect(entry.learningEvidence).toEqual(verdict.learningEvidence);
    expect(Schema.is(ImprovementEntrySchema)(entry)).toBe(true);
  });

  it("incomplete evidence on opt-in keeps the status but drops the pin", () => {
    const report: EvalGateReport = { ...happyReport(false), learningSplit: splitWith(undefined) };
    const verdict = evaluateLiftGate(report, "base", "cand", { ...NO_NOISE, minTiers: 3 });
    expect(verdict.decision).toBe("opt-in");
    const entry = recordGateOutcome(emptyGateLedger(), { ...ENTRY_META, verdict }).entries[0]!;
    expect(entry.status).toBe("opt-in");
    expect(entry.regressionBaseline).toBeUndefined();
  });

  it("complete evidence books adopted with the normal pin", () => {
    const report: EvalGateReport = { ...happyReport(), learningSplit: splitWith(MATCHED) };
    const verdict = evaluateLiftGate(report, "base", "cand", NO_NOISE);
    expect(verdict.decision).toBe("default-on");
    expect(verdict.learningEvidence?.complete).toBe(true);
    const entry = recordGateOutcome(emptyGateLedger(), { ...ENTRY_META, verdict }).entries[0]!;
    expect(entry.status).toBe("adopted");
    expect(entry.regressionBaseline?.liftPp).toBe(verdict.aggregate.liftPp);
    expect(entry.learningEvidence?.complete).toBe(true);
  });

  it("the committed improvement ledger still decodes", () => {
    const committed = resolve(
      import.meta.dir,
      "../../../wiki/Research/Harness-Reports/improvement-ledger.json",
    );
    const parsed: unknown = JSON.parse(readFileSync(committed, "utf8"));
    expect(Schema.decodeUnknownEither(EvalGateLedgerSchema)(parsed)._tag).toBe("Right");
  });
});

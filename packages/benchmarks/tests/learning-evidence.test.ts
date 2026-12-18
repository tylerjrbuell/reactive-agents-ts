// Learning evidence on the bench lift gate (RSI report P1, 2026-12-17).
//
// The bench gate reuses `evaluateLearningEvidence` / `formatLearningEvidence`
// from `@reactive-agents/eval` (one implementation). These tests pin:
// 1. the gate attaches `learningEvidence` only when the report carries a
//    `learningSplit`, and a report without one is byte-identical to before;
// 2. the receipt prints the eval section;
// 3. the ledger copies the block and never pins a regression baseline for a
//    learner entry without a matched arm;
// 4. the re-score fixture loaders (balanced rule, sha256 provenance);
// 5. the re-score of the 2026-11-19 adaptive-calibration run and the
//    2026-08-21 memory-flush ablation.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { evaluateLearningEvidence, type LearningSplit } from "@reactive-agents/eval";
import type { SessionReport, TaskVariantReport } from "../src/types.js";
import { evaluateLiftGate } from "../src/gate/gate.js";
import { formatGateReceipt } from "../src/gate/receipt.js";
import { emptyLedger, recordGateOutcome } from "../src/ledger.js";
import {
  adaptiveReport,
  balancedCells,
  buildAdaptiveFixture,
  loadAdaptiveFixture,
  loadMemoryFlushFixture,
  memoryFlushReport,
  rescoreLearningEvidence,
  sha256Hex,
  type H3CellRecord,
} from "../src/gate/learning-evidence-rescore.js";

// ── fixture builders ─────────────────────────────────────────────
function cell(
  taskId: string,
  tier: string,
  variantId: string,
  solved: readonly number[],
  tokens: number,
): TaskVariantReport {
  return {
    taskId,
    modelVariantId: tier,
    variantId,
    variantLabel: variantId,
    runs: solved.map((s, i) => ({
      runIndex: i,
      dimensions: [{ dimension: "accuracy" as const, score: s }],
      tokensUsed: tokens,
      billedTokens: tokens,
      durationMs: 10,
      status: "pass" as const,
      output: "",
    })),
    meanScores: [
      { dimension: "accuracy" as const, score: solved.reduce((a, b) => a + b, 0) / solved.length },
    ],
    variance: 0,
    meanTokens: tokens,
    meanBilledTokens: tokens,
    meanDurationMs: 10,
    passRate: 1,
    solveRate: solved.filter((s) => s >= 1).length / solved.length,
  };
}

/** Two tiers, two tasks, off vs on: today a DEFAULT-ON verdict with a pinned baseline. */
const TWO_TASK_CELLS: TaskVariantReport[] = [
  cell("t-a", "tier-1", "off", [0, 0, 1, 0], 1000),
  cell("t-a", "tier-1", "on", [1, 1, 1, 0], 1100),
  cell("t-b", "tier-1", "off", [1, 0, 1, 0], 2000),
  cell("t-b", "tier-1", "on", [1, 1, 1, 1], 2100),
  cell("t-a", "tier-2", "off", [0, 0, 0, 0], 500),
  cell("t-a", "tier-2", "on", [1, 1, 0, 1], 540),
  cell("t-b", "tier-2", "off", [0, 1, 0, 0], 800),
  cell("t-b", "tier-2", "on", [1, 1, 1, 0], 820),
];

/** Third task + a matched arm on every task and tier: evidence can be complete. */
const THREE_TASK_MATCHED_CELLS: TaskVariantReport[] = [
  ...TWO_TASK_CELLS,
  cell("t-c", "tier-1", "off", [1, 0, 0, 1], 1500),
  cell("t-c", "tier-1", "on", [1, 1, 0, 1], 1550),
  cell("t-c", "tier-2", "off", [0, 0, 1, 0], 900),
  cell("t-c", "tier-2", "on", [1, 0, 1, 0], 930),
  ...["t-a", "t-b", "t-c"].flatMap((t) => [
    cell(t, "tier-1", "matched", [1, 0, 1, 0], 1200),
    cell(t, "tier-2", "matched", [0, 1, 0, 0], 700),
  ]),
];

function report(taskReports: TaskVariantReport[]): SessionReport {
  return {
    generatedAt: "2026-12-17T00:00:00Z",
    runs: [],
    sessionId: "learning-evidence-test",
    sessionVersion: "1",
    gitSha: "testsha",
    taskReports,
    reproducibility: {
      judgeModelSha: "judge-x",
      judgeCodeSha: "code-y",
      runId: "run-test",
      replayCommand: "bun run bench --session test",
    },
  };
}

const MATCHED_ARM = {
  variantId: "matched",
  budget: "maxIterations=10",
  noFailureTraces: true as const,
  noLearnedArtifacts: true as const,
};

const SPLIT_NO_ARM: LearningSplit = {
  taskRoles: { "t-a": "target", "t-b": "held-out" },
  candidateBudget: "maxIterations=10",
  source: "test pre-registration",
};

const SPLIT_COMPLETE: LearningSplit = {
  taskRoles: { "t-a": "target", "t-b": "related", "t-c": "held-out" },
  candidateBudget: "maxIterations=10",
  matchedArm: MATCHED_ARM,
};

// Captured from `formatGateReceipt(evaluateLiftGate(report(TWO_TASK_CELLS), "off", "on"))`
// BEFORE the learning-evidence change (2026-12-17). A report without `learningSplit`
// must keep printing exactly this.
const RECEIPT_BEFORE =
  "LIFT GATE · on vs off\n  tier                 base    cand      lift       tok  verdict\n  tier-1               37.5    87.5   +50.0pp     +6.7%  PASS\n    · tokens raw +6.7% | billed +6.7% (scored: billed) | billed x1.07/run | cacheHit 0.0%\n    · t-a                       +50.0pp ± 33.3pp  1/4 → 3/4 Fisher p=0.486\n    · t-b                       +50.0pp ± 31.2pp  2/4 → 4/4 Fisher p=0.429\n    · exact McNemar (run-paired, nominal): +4 gained / -0 lost of 8 pairs, p=0.125\n    · runsNeeded: 2181/cell for 80% power at ≥3pp over 2 task(s) (have 4)\n    · passK: underpowered (pass^8 needs n ≥ 8 per cell) — not evaluated, never blocks\n  tier-2               12.5    75.0   +62.5pp     +4.6%  PASS\n    · tokens raw +4.6% | billed +4.6% (scored: billed) | billed x1.05/run | cacheHit 0.0%\n    · t-a                       +75.0pp ± 30.0pp  0/4 → 3/4 Fisher p=0.143\n    · t-b                       +50.0pp ± 33.3pp  1/4 → 3/4 Fisher p=0.486\n    · exact McNemar (run-paired, nominal): +5 gained / -0 lost of 8 pairs, p=0.0625\n    · runsNeeded: 1939/cell for 80% power at ≥3pp over 2 task(s) (have 4)\n    · passK: underpowered (pass^8 needs n ≥ 8 per cell) — not evaluated, never blocks\n  AGGREGATE  56.3pp · 5.6% billed tok · tiers=2\n  DECISION: DEFAULT-ON — DEFAULT-ON · 2 tier(s) · 56.3pp lift · 5.6% billed tok — clears ≥3pp ∧ ≤15% on all tiers";

// Captured from `recordGateOutcome(emptyLedger(), LEDGER_PARAMS + that verdict)` BEFORE the change.
const LEDGER_BEFORE =
  '{"version":1,"entries":[{"id":"e1","createdAt":"2026-12-17T00:00:00Z","weakness":"w","hypothesis":"h","baselineVariantId":"off","candidateVariantId":"on","decision":"default-on","liftPp":56.25,"tokenOverheadPct":5.641025641025641,"rationale":"DEFAULT-ON · 2 tier(s) · 56.3pp lift · 5.6% billed tok — clears ≥3pp ∧ ≤15% on all tiers","regressionBaseline":{"metric":"accuracy","baselineVariantId":"off","candidateVariantId":"on","liftPp":56.25,"tokenOverheadPct":5.641025641025641,"tiersCovered":2,"pinnedAt":"2026-12-17T00:00:00Z"},"status":"adopted"}]}';

const LEDGER_PARAMS = {
  id: "e1",
  createdAt: "2026-12-17T00:00:00Z",
  weakness: "w",
  hypothesis: "h",
  metric: "accuracy",
} as const;

// ── 1. gate attach ───────────────────────────────────────────────
describe("bench lift gate: learning evidence attach", () => {
  it("without learningSplit: no learningEvidence and the receipt is byte-identical", () => {
    const verdict = evaluateLiftGate(report(TWO_TASK_CELLS), "off", "on");
    expect("learningEvidence" in verdict).toBe(false);
    expect(formatGateReceipt(verdict)).toBe(RECEIPT_BEFORE);
  });

  it("with learningSplit: attaches eval's evaluateLearningEvidence, decision unchanged", () => {
    const plain = evaluateLiftGate(report(TWO_TASK_CELLS), "off", "on");
    const verdict = evaluateLiftGate(
      { ...report(TWO_TASK_CELLS), learningSplit: SPLIT_NO_ARM },
      "off",
      "on",
    );
    expect(verdict.decision).toBe(plain.decision);
    expect(verdict.rationale).toBe(plain.rationale);
    expect(verdict.learningEvidence).toEqual(
      evaluateLearningEvidence({ taskReports: TWO_TASK_CELLS }, "off", "on", SPLIT_NO_ARM),
    );
    expect(verdict.learningEvidence?.complete).toBe(false);
    expect(verdict.learningEvidence?.missing).toEqual(["related-transfer", "matched-arm"]);
  });
});

// ── 2. receipt ───────────────────────────────────────────────────
describe("bench receipt: learning evidence section", () => {
  it("appends the eval LEARNING EVIDENCE lines after DECISION only when present", () => {
    const verdict = evaluateLiftGate(
      { ...report(TWO_TASK_CELLS), learningSplit: SPLIT_NO_ARM },
      "off",
      "on",
    );
    const receipt = formatGateReceipt(verdict);
    expect(receipt.startsWith(RECEIPT_BEFORE)).toBe(true);
    const tail = receipt.slice(RECEIPT_BEFORE.length);
    expect(tail).toContain(
      "LEARNING EVIDENCE · INCOMPLETE (missing: related-transfer, matched-arm) · source=test pre-registration",
    );
    expect(tail).toContain("target repair");
    expect(tail).toContain("related transfer      not measured (no tasks with role related in the report)");
    expect(tail).toContain("held-out net change");
    expect(tail).toContain("matched arm: none · budget matched no");
    expect(tail).toContain("No lift claim: this block reads evidence; the DECISION above is unchanged.");
  });
});

// ── 3. ledger ────────────────────────────────────────────────────
describe("bench ledger: learning evidence pass-through", () => {
  it("without the block: the entry is identical to the pre-change writer", () => {
    const verdict = evaluateLiftGate(report(TWO_TASK_CELLS), "off", "on");
    const ledger = recordGateOutcome(emptyLedger(), { ...LEDGER_PARAMS, verdict });
    expect(JSON.stringify(ledger)).toBe(LEDGER_BEFORE);
  });

  it("copies the block and does not pin a baseline when the matched arm is missing", () => {
    const verdict = evaluateLiftGate(
      { ...report(TWO_TASK_CELLS), learningSplit: SPLIT_NO_ARM },
      "off",
      "on",
    );
    expect(verdict.decision).toBe("default-on"); // would pin without the rule
    const entry = recordGateOutcome(emptyLedger(), { ...LEDGER_PARAMS, verdict }).entries[0]!;
    expect(entry.learningEvidence).toEqual(verdict.learningEvidence!);
    expect(entry.regressionBaseline).toBeUndefined();
    expect(entry.status).toBe("adopted"); // no status remap
  });

  it("does not pin when the matched arm's budget differs (matched-arm-budget)", () => {
    const verdict = evaluateLiftGate(
      {
        ...report(THREE_TASK_MATCHED_CELLS),
        learningSplit: { ...SPLIT_COMPLETE, matchedArm: { ...MATCHED_ARM, budget: "maxIterations=5" } },
      },
      "off",
      "on",
    );
    expect(verdict.learningEvidence?.missing).toEqual(["matched-arm-budget"]);
    const entry = recordGateOutcome(emptyLedger(), { ...LEDGER_PARAMS, verdict }).entries[0]!;
    expect(entry.regressionBaseline).toBeUndefined();
  });

  it("pins normally with complete evidence", () => {
    const verdict = evaluateLiftGate(
      { ...report(THREE_TASK_MATCHED_CELLS), learningSplit: SPLIT_COMPLETE },
      "off",
      "on",
    );
    expect(verdict.learningEvidence?.complete).toBe(true);
    expect(verdict.decision).toBe("default-on");
    const entry = recordGateOutcome(emptyLedger(), { ...LEDGER_PARAMS, verdict }).entries[0]!;
    expect(entry.learningEvidence?.complete).toBe(true);
    expect(entry.regressionBaseline?.liftPp).toBe(verdict.aggregate.liftPp);
  });

  // Owner ruling 2026-12-17: one rule for both ledger writers (eval's): any
  // incomplete learning-evidence block skips the pin, even with a matched arm.
  it("does not pin when the matched arm was read but held-out net change is unmeasured; status unchanged", () => {
    const split: LearningSplit = { ...SPLIT_COMPLETE, taskRoles: { "t-a": "target", "t-b": "related" } };
    const verdict = evaluateLiftGate(
      { ...report(THREE_TASK_MATCHED_CELLS), learningSplit: split },
      "off",
      "on",
    );
    expect(verdict.decision).toBe("default-on");
    expect(verdict.aggregate.liftPp).toBeGreaterThan(0);
    expect(verdict.learningEvidence?.matchedArm.budgetMatched).toBe(true);
    expect(verdict.learningEvidence?.complete).toBe(false);
    expect(verdict.learningEvidence?.missing).toEqual(["held-out-net-change"]);
    const entry = recordGateOutcome(emptyLedger(), { ...LEDGER_PARAMS, verdict }).entries[0]!;
    expect(entry.regressionBaseline).toBeUndefined();
    expect(entry.status).toBe("adopted"); // no status remap
  });

  it("does not pin when the matched arm was read but related transfer is unmeasured", () => {
    const split: LearningSplit = { ...SPLIT_COMPLETE, taskRoles: { "t-a": "target", "t-c": "held-out" } };
    const verdict = evaluateLiftGate(
      { ...report(THREE_TASK_MATCHED_CELLS), learningSplit: split },
      "off",
      "on",
    );
    expect(verdict.learningEvidence?.missing).toEqual(["related-transfer"]);
    const entry = recordGateOutcome(emptyLedger(), { ...LEDGER_PARAMS, verdict }).entries[0]!;
    expect(entry.regressionBaseline).toBeUndefined();
    expect(entry.status).toBe("adopted");
  });
});

// ── 4. fixture loaders ───────────────────────────────────────────
function rec(arm: string, taskId: string, run: number, inconclusive = false): H3CellRecord {
  return { arm, taskId, run, tier: "m", accuracy: 1, billedTokens: 10, tokens: 10, inconclusive };
}

describe("re-score fixture loaders", () => {
  it("balanced rule keeps a (taskId, run) pair only when every arm has a measured cell", () => {
    const cells = [
      rec("off", "a", 0), rec("on", "a", 0), rec("swap", "a", 0),
      rec("off", "a", 1), rec("on", "a", 1), // swap missing
      rec("off", "b", 0), rec("on", "b", 0, true), rec("swap", "b", 0), // on inconclusive
    ];
    const r = balancedCells(cells, ["off", "on", "swap"]);
    expect(r.keptPairs).toBe(1);
    expect(r.kept.map((c) => `${c.arm}|${c.taskId}|${c.run}`).sort()).toEqual([
      "off|a|0", "on|a|0", "swap|a|0",
    ]);
    expect(r.dropped).toEqual([
      { taskId: "a", run: 1, measuredIn: ["off", "on"] },
      { taskId: "b", run: 0, measuredIn: ["off", "swap"] },
    ]);
  });

  it("buildAdaptiveFixture records the sha256 of each source file's bytes", () => {
    const text = JSON.stringify({
      gitSha: "abc",
      provenance: { gitSha: "def" },
      cells: [{ taskId: "a", tier: "m", run: 0, accuracy: 1, billedTokens: 5, tokens: 6, inconclusive: false }],
    });
    const f = buildAdaptiveFixture([{ arm: "off", path: "/x/off.json", text }]);
    expect(f.source.sha256["off"]).toBe(sha256Hex(text));
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(f.source.gitSha).toBe("def");
    expect(f.cells).toEqual([
      { arm: "off", taskId: "a", run: 0, tier: "m", accuracy: 1, billedTokens: 5, tokens: 6, inconclusive: false },
    ]);
  });

  it("committed fixtures carry a 64-hex sha256 per source", () => {
    const a = loadAdaptiveFixture();
    for (const arm of ["off", "on", "swap"]) expect(a.source.sha256[arm]).toMatch(/^[0-9a-f]{64}$/);
    expect(a.cells.length).toBe(131);
    const m = loadMemoryFlushFixture();
    expect(m.source.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("memory-flush cogito cells match the ablation's raw JSON line", () => {
    const md = readFileSync(
      fileURLToPath(
        new URL(
          "../../../wiki/Research/Ablations/2026-08-21-memory-bootstrap-flush-default-on.md",
          import.meta.url,
        ),
      ),
      "utf8",
    );
    const line = md.split("\n").find((l) => l.startsWith('{"runs":4,"tierSpecs"'));
    expect(line).toBeDefined();
    const raw = JSON.parse(line!) as {
      cells: { arm: string; run: number; correct: boolean; combinedTokens: number }[];
    };
    const fromMd = raw.cells.map((c) => `${c.arm}|${c.run}|${c.correct}|${c.combinedTokens}`).sort();
    const fromFixture = loadMemoryFlushFixture()
      .cells.filter((c) => c.tier === "cogito:14b")
      .map((c) => `${c.arm}|${c.run}|${c.correct}|${c.combinedTokens}`)
      .sort();
    expect(fromFixture).toEqual(fromMd);
  });
});

// ── 5. re-score pins ─────────────────────────────────────────────
describe("zero-token re-score under the learning split", () => {
  it("adaptive calibration: balanced 43/arm, held-out measured, INCOMPLETE without a matched arm", () => {
    const fixture = loadAdaptiveFixture();
    const built = adaptiveReport(fixture);
    expect(built.keptPairs).toBe(43);
    expect(built.dropped).toEqual([{ taskId: "h3-plan-only", run: 3, measuredIn: ["off", "on"] }]);
    const { verdict } = rescoreLearningEvidence(built.report, "off", "on");
    const ev = verdict.learningEvidence!;
    expect(ev.complete).toBe(false);
    expect(ev.missing).toEqual(["target-repair", "related-transfer", "matched-arm"]);
    expect(ev.heldOutNetChange.measured).toBe(true);
    // Same paired-by-task read as the 2026-11-19 README (+10.7pp, band +/-9.7).
    expect(ev.heldOutNetChange.liftPp!.toFixed(1)).toBe("10.7");
    expect(ev.heldOutNetChange.stdErrPp!.toFixed(1)).toBe("9.7");
    expect(ev.heldOutNetChange.taskIds.length).toBe(12);
    expect(ev.heldOutNetChange.matchedSharePct).toBeNull();
    expect(ev.heldOutNetChange.matchedShareReason).toBe("no matched arm");
    expect(ev.matchedArm.variantId).toBeNull();
    expect(verdict.decision).toBe("opt-in");
    expect(verdict.perTier.every((t) => t.tokenFree === true)).toBe(true);
  });

  it("memory flush: target repair measured and positive, related and held-out not measured", () => {
    const { verdict } = rescoreLearningEvidence(memoryFlushReport(loadMemoryFlushFixture()), "off", "on");
    const ev = verdict.learningEvidence!;
    expect(ev.complete).toBe(false);
    expect(ev.missing).toEqual(["related-transfer", "held-out-net-change", "matched-arm"]);
    expect(ev.targetRepair.measured).toBe(true);
    expect(ev.targetRepair.liftPp!).toBeGreaterThan(0);
    expect(ev.targetRepair.liftPp!.toFixed(1)).toBe("83.3"); // mean of +100.0 (cogito) and +66.7 (qwen3)
    expect(ev.targetRepair.stdErrPp!.toFixed(1)).toBe("22.5");
    expect(ev.targetRepair.matchedShareReason).toBe("no matched arm");
    expect(verdict.decision).toBe("opt-in");
    // Local tiers are token-free (gateOptionsFor): the overhead is reported, not binding.
    expect(verdict.perTier.every((t) => t.tokenFree === true)).toBe(true);
    expect(ev.relatedTransfer.liftPp).toBeNull();
    expect(ev.heldOutNetChange.liftPp).toBeNull();
    // Overhead is unchanged by the split: the gate rows still read +80.6% / +120.9%.
    const byTier = new Map(verdict.perTier.map((t) => [t.tier, t.billedTokenOverheadPct.toFixed(1)]));
    expect(byTier.get("cogito:14b")).toBe("80.6");
    expect(byTier.get("qwen3:14b")).toBe("120.9");
  });
});

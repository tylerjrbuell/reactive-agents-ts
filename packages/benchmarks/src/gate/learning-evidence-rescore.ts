// File: src/gate/learning-evidence-rescore.ts — zero-token re-score of two past
// learner runs under the learning split (RSI report P1, 2026-12-17).
//
//   bun packages/benchmarks/src/gate/learning-evidence-rescore.ts
//   bun packages/benchmarks/src/gate/learning-evidence-rescore.ts --build-adaptive-fixture <h3 results dir>
//
// Reads two committed fixtures under `tests/fixtures/learning-evidence/`, builds
// `{ taskReports, learningSplit }` reports, runs the bench lift gate and prints
// both receipts. The task roles come from each run's own design docs, decided
// before any number was read (report: wiki/Research/Harness-Reports/
// 2026-12-17-learning-evidence-rescore/README.md). It makes no lift claim:
// neither run had a matched arm, so both reads are INCOMPLETE by construction.
//
// `--build-adaptive-fixture` regenerates the adaptive fixture from the H3 results
// files `off.json`, `on.json`, `swap.json` in the given dir (sha256 recorded).
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import type { LearningSplit } from "@reactive-agents/eval";
import { aggregateRuns } from "../aggregate.js";
import type { RunScore, TaskVariantReport } from "../types.js";
import { evaluateLiftGate } from "./gate.js";
import { gateOptionsFor, type GateModel } from "./options.js";
import { formatGateReceipt } from "./receipt.js";
import { DEFAULT_LIFT_POLICY, type GateVerdict, type LiftGateReport, type LiftPolicy } from "./types.js";

/** Committed fixture dir (`packages/benchmarks/tests/fixtures/learning-evidence/`). */
export const FIXTURE_DIR = fileURLToPath(new URL("../../tests/fixtures/learning-evidence/", import.meta.url));
const ADAPTIVE_FIXTURE = "adaptive-calibration-2026-11-19.json";
const MEMORY_FLUSH_FIXTURE = "memory-flush-2026-08-21.json";
const ADAPTIVE_ARMS = ["off", "on", "swap"] as const;

// ── fixture schemas ───────────────────────────────────────────────

const H3CellRecordSchema = Schema.Struct({
  arm: Schema.String,
  taskId: Schema.String,
  run: Schema.Number,
  tier: Schema.String,
  accuracy: Schema.Number,
  /** `null` when the run billed nothing it could report (H3 abstentions with 0 tokens); read as raw. */
  billedTokens: Schema.NullOr(Schema.Number),
  /** Raw tokens, kept so the receipt's raw leg is read, not copied from billed. */
  tokens: Schema.Number,
  inconclusive: Schema.Boolean,
});
/** One H3 cell, reduced to the fields the re-score reads. */
export type H3CellRecord = typeof H3CellRecordSchema.Type;

const AdaptiveFixtureSchema = Schema.Struct({
  source: Schema.Struct({
    paths: Schema.Record({ key: Schema.String, value: Schema.String }),
    sha256: Schema.Record({ key: Schema.String, value: Schema.String }),
    gitSha: Schema.String,
    designDocs: Schema.Array(Schema.String),
  }),
  balancedRule: Schema.String,
  cells: Schema.Array(H3CellRecordSchema),
});
/** Every cell of the 2026-11-19 adaptive-calibration run (all arms, unfiltered). */
export type AdaptiveFixture = typeof AdaptiveFixtureSchema.Type;

const MemoryFlushFixtureSchema = Schema.Struct({
  source: Schema.Struct({ path: Schema.String, sha256: Schema.String, note: Schema.String }),
  cells: Schema.Array(
    Schema.Struct({
      tier: Schema.String,
      arm: Schema.Literal("on", "off"),
      run: Schema.Number,
      correct: Schema.Boolean,
      combinedTokens: Schema.Number,
      from: Schema.Literal("raw-json-line", "wiki-table"),
    }),
  ),
});
/** Per-run cells of the 2026-08-21 memory bootstrap/flush ablation. */
export type MemoryFlushFixture = typeof MemoryFlushFixtureSchema.Type;

/** The H3 results-file fields the fixture builder reads. */
const H3ResultsSchema = Schema.Struct({
  gitSha: Schema.optional(Schema.String),
  provenance: Schema.optional(Schema.Struct({ gitSha: Schema.optional(Schema.String) })),
  cells: Schema.Array(
    Schema.Struct({
      taskId: Schema.String,
      tier: Schema.String,
      run: Schema.Number,
      accuracy: Schema.Number,
      billedTokens: Schema.NullOr(Schema.Number),
      tokens: Schema.Number,
      inconclusive: Schema.Boolean,
    }),
  ),
});

/** Hex sha256 of a text's UTF-8 bytes. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// ── adaptive calibration (2026-11-19) ─────────────────────────────

const BALANCED_RULE =
  "keep a (taskId, run) pair only when every arm (off, on, swap) has a measured (non-inconclusive) cell for it";

/**
 * Build the adaptive fixture from the raw H3 results files: every cell, each
 * file's sha256 and the run's git sha (from `provenance`, else top level).
 *
 * @param files - One entry per arm: arm id, source path and file text
 * @returns The fixture (cells unfiltered; the balanced rule runs in the loader)
 */
export function buildAdaptiveFixture(
  files: readonly { readonly arm: string; readonly path: string; readonly text: string }[],
): AdaptiveFixture {
  const parsed = files.map((f) => ({ ...f, results: Schema.decodeUnknownSync(H3ResultsSchema)(JSON.parse(f.text)) }));
  const gitShas = [...new Set(parsed.map((p) => p.results.provenance?.gitSha ?? p.results.gitSha ?? "unknown"))];
  return {
    source: {
      paths: Object.fromEntries(parsed.map((p) => [p.arm, p.path])),
      sha256: Object.fromEntries(parsed.map((p) => [p.arm, sha256Hex(p.text)])),
      gitSha: gitShas.join(","),
      designDocs: [
        "wiki/Research/Harness-Reports/2026-11-19-adaptive-lift/PREDICTIONS.md",
        "wiki/Research/Harness-Reports/2026-11-19-adaptive-lift/README.md",
        "wiki/Research/Harness-Reports/2026-11-19-adaptive-lift/drive-spec-cogito.json",
      ],
    },
    balancedRule: BALANCED_RULE,
    cells: parsed.flatMap((p) =>
      p.results.cells.map((c) => ({
        arm: p.arm,
        taskId: c.taskId,
        run: c.run,
        tier: c.tier,
        accuracy: c.accuracy,
        billedTokens: c.billedTokens,
        tokens: c.tokens,
        inconclusive: c.inconclusive,
      })),
    ),
  };
}

/** A (taskId, run) pair the balanced rule dropped, and the arms that did measure it. */
export interface DroppedPair {
  readonly taskId: string;
  readonly run: number;
  readonly measuredIn: readonly string[];
}

/**
 * The balanced rule: keep a (taskId, run) pair only when every arm has a
 * measured (non-inconclusive) cell for it. Deterministic: dropped pairs are
 * sorted by task then run, `measuredIn` follows `arms` order.
 *
 * @param cells - Cells of all arms
 * @param arms - Arm ids that must all be present
 * @returns Kept cells, the kept pair count and the dropped pairs
 */
export function balancedCells(
  cells: readonly H3CellRecord[],
  arms: readonly string[],
): { readonly kept: readonly H3CellRecord[]; readonly keptPairs: number; readonly dropped: readonly DroppedPair[] } {
  const key = (taskId: string, run: number): string => `${taskId}\u0000${run}`;
  const measured = new Map<string, Map<string, H3CellRecord>>();
  const pairs = new Map<string, { taskId: string; run: number }>();
  for (const c of cells) {
    const k = key(c.taskId, c.run);
    pairs.set(k, { taskId: c.taskId, run: c.run });
    if (c.inconclusive || !arms.includes(c.arm)) continue;
    const byArm = measured.get(k) ?? new Map<string, H3CellRecord>();
    if (!byArm.has(c.arm)) byArm.set(c.arm, c);
    measured.set(k, byArm);
  }
  const ordered = [...pairs.entries()].sort(([, a], [, b]) =>
    a.taskId === b.taskId ? a.run - b.run : a.taskId < b.taskId ? -1 : 1,
  );
  const kept: H3CellRecord[] = [];
  const dropped: DroppedPair[] = [];
  for (const [k, pair] of ordered) {
    const byArm = measured.get(k) ?? new Map<string, H3CellRecord>();
    if (arms.every((a) => byArm.has(a))) {
      for (const a of arms) kept.push(byArm.get(a)!);
    } else {
      dropped.push({ ...pair, measuredIn: arms.filter((a) => byArm.has(a)) });
    }
  }
  return { kept, keptPairs: kept.length / Math.max(1, arms.length), dropped };
}

// ── report building ───────────────────────────────────────────────

/** A re-score input: cells, the learning split and the tiers (for token-free classification). */
export interface RescoreReport extends LiftGateReport {
  readonly taskReports: readonly TaskVariantReport[];
  readonly learningSplit: LearningSplit;
  readonly models: readonly GateModel[];
}

interface RunCell {
  readonly variantId: string;
  readonly taskId: string;
  readonly tier: string;
  readonly runIndex: number;
  readonly accuracy: number;
  readonly tokens: number;
  readonly billedTokens: number | null;
}

/** Group run cells into one bench cell per (variant, task, tier), via the runner's `aggregateRuns`. */
function toTaskReports(cells: readonly RunCell[]): TaskVariantReport[] {
  const groups = new Map<string, RunCell[]>();
  for (const c of cells) {
    const k = `${c.variantId}\u0000${c.taskId}\u0000${c.tier}`;
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  return [...groups.values()].map((cs) => {
    const first = cs[0]!;
    const runs: RunScore[] = cs.map((c) => ({
      runIndex: c.runIndex,
      dimensions: [{ dimension: "accuracy", score: c.accuracy }],
      tokensUsed: c.tokens,
      // Unreported billed falls back to raw, never to 0 (`RunScore.billedTokens`).
      ...(c.billedTokens !== null ? { billedTokens: c.billedTokens } : {}),
      durationMs: 0,
      status: "pass",
      output: "",
    }));
    const variant = { type: "internal" as const, id: first.variantId, label: first.variantId, config: {} };
    return aggregateRuns(first.taskId, first.tier, variant, runs);
  });
}

const ollamaTiers = (cells: readonly { readonly tier: string }[]): GateModel[] =>
  [...new Set(cells.map((c) => c.tier))].sort().map((id) => ({ id, provider: "ollama" }));

/**
 * The adaptive-calibration report: balanced cells of all three arms (`off` =
 * baseline, `on` = candidate, `swap` = context only). Every task is `held-out`:
 * calibration learns from model probes, never from these bench tasks. No
 * matched arm: OFF also sets `RA_ACT_OR_ANSWER=0`, and SWAP carries another
 * model's learned calibration artifact.
 *
 * @param fixture - The adaptive fixture
 * @returns The report plus the balanced-rule counts
 */
export function adaptiveReport(fixture: AdaptiveFixture): {
  readonly report: RescoreReport;
  readonly keptPairs: number;
  readonly dropped: readonly DroppedPair[];
} {
  const { kept, keptPairs, dropped } = balancedCells(fixture.cells, ADAPTIVE_ARMS);
  const taskIds = [...new Set(kept.map((c) => c.taskId))].sort();
  return {
    report: {
      taskReports: toTaskReports(
        kept.map((c) => ({ ...c, variantId: c.arm, runIndex: c.run })),
      ),
      learningSplit: {
        taskRoles: Object.fromEntries(taskIds.map((t) => [t, "held-out" as const])),
        // Declared cell budget, drive-spec-cogito.json ("cellTimeoutSec": 180, "k": 5).
        candidateBudget: "cellTimeoutSec=180,k=5",
        source: "wiki/Research/Harness-Reports/2026-11-19-adaptive-lift/PREDICTIONS.md",
      },
      models: ollamaTiers(kept),
    },
    keptPairs,
    dropped,
  };
}

/**
 * The memory-flush report: one task `session-2-recall` per tier, `off` vs `on`,
 * accuracy 1/0 = all three facts recalled, billed = raw = `combinedTokens`
 * (local tiers). The task is `target` (the learner saw session-1 facts of
 * exactly this failure class); no related or held-out task was run; no matched arm.
 *
 * @param fixture - The memory-flush fixture
 * @returns The re-score report
 */
export function memoryFlushReport(fixture: MemoryFlushFixture): RescoreReport {
  return {
    taskReports: toTaskReports(
      fixture.cells.map((c) => ({
        variantId: c.arm,
        taskId: "session-2-recall",
        tier: c.tier,
        runIndex: c.run,
        accuracy: c.correct ? 1 : 0,
        tokens: c.combinedTokens,
        billedTokens: c.combinedTokens,
      })),
    ),
    learningSplit: {
      taskRoles: { "session-2-recall": "target" },
      // Declared in memory-bootstrap-ablation.ts at b37c78668: `.withMaxIterations(8)`, reactive strategy, both arms.
      candidateBudget: "maxIterations=8,strategy=reactive (per session)",
      source: "wiki/Research/Ablations/2026-08-21-memory-bootstrap-flush-default-on.md",
    },
    models: ollamaTiers(fixture.cells),
  };
}

// ── loaders + gate ────────────────────────────────────────────────

const readFixture = (name: string, dir: string): unknown => JSON.parse(readFileSync(join(dir, name), "utf8"));

/** Load the committed adaptive fixture. */
export function loadAdaptiveFixture(dir: string = FIXTURE_DIR): AdaptiveFixture {
  return Schema.decodeUnknownSync(AdaptiveFixtureSchema)(readFixture(ADAPTIVE_FIXTURE, dir));
}

/** Load the committed memory-flush fixture. */
export function loadMemoryFlushFixture(dir: string = FIXTURE_DIR): MemoryFlushFixture {
  return Schema.decodeUnknownSync(MemoryFlushFixtureSchema)(readFixture(MEMORY_FLUSH_FIXTURE, dir));
}

/**
 * Run the bench lift gate on a re-score report with the bench CLI's tier
 * options (`gateOptionsFor`: ollama tiers are token-free, the cost leg is
 * reported, never binding).
 *
 * @param report - Re-score report
 * @param baselineVariantId - Baseline variant id
 * @param candidateVariantId - Candidate variant id
 * @param policy - Lift policy (default `DEFAULT_LIFT_POLICY`)
 * @returns The verdict (with `learningEvidence`) and its receipt
 */
export function rescoreLearningEvidence(
  report: RescoreReport,
  baselineVariantId: string,
  candidateVariantId: string,
  policy: LiftPolicy = DEFAULT_LIFT_POLICY,
): { readonly verdict: GateVerdict; readonly receipt: string } {
  const verdict = evaluateLiftGate(report, baselineVariantId, candidateVariantId, policy, gateOptionsFor(report.models));
  return { verdict, receipt: formatGateReceipt(verdict, policy) };
}

function main(argv: readonly string[]): number {
  const buildIdx = argv.indexOf("--build-adaptive-fixture");
  if (buildIdx >= 0) {
    const dir = argv[buildIdx + 1];
    if (dir === undefined) {
      console.error("--build-adaptive-fixture needs the H3 results dir (off.json, on.json, swap.json)");
      return 2;
    }
    const files = ADAPTIVE_ARMS.map((arm) => {
      const path = join(dir, `${arm}.json`);
      // Recorded home-relative (`~/...`), as the run's own README names it.
      const shown = path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path;
      return { arm, path: shown, text: readFileSync(path, "utf8") };
    });
    const out = join(FIXTURE_DIR, ADAPTIVE_FIXTURE);
    const { cells, ...head } = buildAdaptiveFixture(files);
    // One cell per line so the committed fixture diffs per cell.
    const body = JSON.stringify(head, null, 2).replace(/\n}$/, "");
    writeFileSync(out, `${body},\n  "cells": [\n${cells.map((c) => `    ${JSON.stringify(c)}`).join(",\n")}\n  ]\n}\n`, "utf8");
    console.log(`wrote ${out}`);
    return 0;
  }

  const adaptive = adaptiveReport(loadAdaptiveFixture());
  const a = rescoreLearningEvidence(adaptive.report, "off", "on");
  console.log("== Re-score 1: adaptive calibration, cogito:8b, 2026-11-19 ==");
  console.log(
    `balanced rule: ${adaptive.keptPairs} (taskId, run) pairs kept per arm; dropped: ` +
      (adaptive.dropped.map((d) => `${d.taskId} run ${d.run} (measured in ${d.measuredIn.join("+")})`).join("; ") || "none"),
  );
  console.log(a.receipt);
  const { learningSplit: _context, ...withoutSplit } = adaptive.report;
  const swap = evaluateLiftGate(withoutSplit, "on", "swap", DEFAULT_LIFT_POLICY, gateOptionsFor(adaptive.report.models));
  console.log(
    `  context only (SWAP vs ON; SWAP carries another model's learned calibration, so it is NOT a matched arm): ` +
      `${swap.aggregate.liftPp >= 0 ? "+" : ""}${swap.aggregate.liftPp.toFixed(1)}pp, billed ${swap.aggregate.billedTokenOverheadPct >= 0 ? "+" : ""}${swap.aggregate.billedTokenOverheadPct.toFixed(1)}%`,
  );

  const m = rescoreLearningEvidence(memoryFlushReport(loadMemoryFlushFixture()), "off", "on");
  console.log("\n== Re-score 2: memory bootstrap/flush, cogito:14b + qwen3:14b, 2026-08-21 ==");
  console.log(m.receipt);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));

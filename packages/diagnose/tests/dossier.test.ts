import { describe, it, expect, afterAll, spyOn } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attribution, AttributionReason, AttributionVerdict, CauseConfidence } from "@reactive-agents/trace";
import {
  buildDossier,
  renderDossierMarkdown,
  dossierCommand,
  ATTRIBUTABILITY_WEIGHT,
  RANKING_RULE,
} from "../src/commands/dossier.js";
import type { CohortAttribution } from "../src/commands/attribute.js";
import { DiagnoseUsageError, TraceNotFoundError } from "../src/errors.js";

const TRACE_FIXTURES = join(import.meta.dir, "../../trace/tests/fixtures");
const EXAMPLE = join(import.meta.dir, "../examples/failed-run.jsonl");
const CLI = join(import.meta.dir, "../src/cli.ts");

const tmp = mkdtempSync(join(tmpdir(), "dossier-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// ── Pure-core fixtures: hand-built attributions ─────────────────────────────

const attr = (
  runId: string,
  verdict: AttributionVerdict,
  reason: AttributionReason,
  confidence: CauseConfidence = "decisive",
  extra: Partial<Attribution> = {},
): CohortAttribution => ({
  path: `/traces/${runId}.jsonl`,
  attribution: { runId, verdict, reason, confidence, evidence: [], missing: [], alsoMatched: [], failureSignals: [], ...extra },
  activity: new Set<string>(),
  surfaceCache: [],
});

describe("buildDossier", () => {
  it("ranks harness reasons by score, then runs, then reason, and counts excluded verdicts", () => {
    const cohort = [
      attr("a1", "harness", "harness:false-veto"),
      attr("b1", "harness", "harness:strategy-error", "probable"),
      attr("b2", "harness", "harness:strategy-error", "probable"),
      attr("c1", "harness", "harness:terminal-mislabel"),
      attr("m1", "model", "model:never-engaged"),
      attr("e1", "environment", "environment:provider-error"),
      attr("u1", "unattributed", "unattributed", "insufficient-trace"),
      attr("ok", "not-failed", "not-failed"),
    ];
    const d = buildDossier(cohort);
    // strategy-error: 2 runs x 0.5 = 1 (runs 2) beats the score-1 single-run reasons;
    // false-veto vs terminal-mislabel tie on score and runs -> reason asc.
    expect(d.proposals.map((p) => [p.rank, p.reason, p.runs, p.score])).toEqual([
      [1, "harness:strategy-error", 2, 1],
      [2, "harness:false-veto", 1, 1],
      [3, "harness:terminal-mislabel", 1, 1],
    ]);
    expect(d.summary).toEqual({ runs: 8, notFailed: 1, failed: 7, harnessFailed: 4, excluded: { model: 1, environment: 1, unattributed: 1 } });
    expect(d.proposals[0]?.shareOfFailed).toBeCloseTo(2 / 7);
    expect(d.ranking).toBe(RANKING_RULE);
    expect(d.note).toContain("No lift is claimed");
    expect(JSON.stringify(d)).not.toContain("model:never-engaged");
  });

  it("is deterministic regardless of input order", () => {
    const cohort = [
      attr("x", "harness", "harness:terminal-mislabel"),
      attr("y", "harness", "harness:false-veto"),
      attr("z", "harness", "harness:strategy-error", "probable"),
    ];
    const forward = buildDossier(cohort);
    const backward = buildDossier([...cohort].reverse());
    expect(backward.proposals).toEqual(forward.proposals);
  });

  it("down-weights insufficient-trace runs but still lists them", () => {
    const d = buildDossier([
      attr("w1", "harness", "harness:ungrounded-success", "insufficient-trace"),
      attr("w2", "harness", "harness:ungrounded-success", "insufficient-trace"),
      attr("w3", "harness", "harness:false-veto"),
    ]);
    expect(ATTRIBUTABILITY_WEIGHT["insufficient-trace"]).toBe(0.25);
    // 2 x 0.25 = 0.5 < 1: the lone decisive reason outranks the more frequent weak one.
    expect(d.proposals.map((p) => [p.reason, p.score, p.runs])).toEqual([
      ["harness:false-veto", 1, 1],
      ["harness:ungrounded-success", 0.5, 2],
    ]);
    expect(d.proposals[1]?.confidence).toEqual({ decisive: 0, probable: 0, "insufficient-trace": 2 });
    expect(d.proposals[1]?.evidence.map((e) => e.runId).sort()).toEqual(["w1", "w2"]);
  });

  it("orders evidence decisive-first, caps it, and merges missing, alsoMatched and activity", () => {
    const withAct = (c: CohortAttribution, keys: string[]): CohortAttribution => ({ ...c, activity: new Set(keys) });
    const d = buildDossier(
      [
        withAct(attr("p", "harness", "harness:false-veto", "probable", { missing: ["sig.b"], alsoMatched: ["harness:terminal-mislabel"] }), ["guard:x", "only-p"]),
        withAct(
          attr("d", "harness", "harness:false-veto", "decisive", {
            missing: ["sig.a", "sig.b"],
            evidence: [{ eventKind: "run-completed", seq: 3, detail: "marked failure" }],
            divergenceTurn: { iter: 2, seq: 9 },
          }),
          ["guard:x"],
        ),
        withAct(attr("i", "harness", "harness:false-veto", "insufficient-trace"), []),
      ],
      { evidenceLimit: 2 },
    );
    const p = d.proposals[0];
    expect(p?.evidence.map((e) => e.runId)).toEqual(["d", "p"]);
    expect(p?.evidence[0]).toMatchObject({ path: "/traces/d.jsonl", divergenceTurn: { iter: 2, seq: 9 }, events: [{ eventKind: "run-completed", seq: 3 }] });
    expect(p?.missing).toEqual(["sig.a", "sig.b"]);
    expect(p?.alsoMatched).toEqual(["harness:terminal-mislabel"]);
    expect(p?.activity).toEqual([
      { key: "guard:x", runs: 2 },
      { key: "only-p", runs: 1 },
    ]);
    expect(p?.nextStep).toContain("harness:false-veto");
    expect(p?.nextStep).toContain("bun run repo scope");
    expect(p?.nextStep).toContain("h3/verdict.ts");
  });

  it("empty cohort and cohort with no harness failures give an explicit empty dossier", () => {
    for (const cohort of [[], [attr("m", "model", "model:never-engaged"), attr("ok", "not-failed", "not-failed")]]) {
      const d = buildDossier(cohort);
      expect(d.proposals).toEqual([]);
      expect(d.omittedProposals).toBe(0);
      expect(renderDossierMarkdown(d)).toContain("No harness-attributable failures.");
    }
    expect(buildDossier([attr("m", "model", "model:never-engaged")]).summary.excluded.model).toBe(1);
  });

  it("--top larger than the reasons keeps all; smaller truncates and reports the omitted count", () => {
    const cohort = [attr("a", "harness", "harness:false-veto"), attr("b", "harness", "harness:terminal-mislabel")];
    expect(buildDossier(cohort, { top: 10 }).proposals).toHaveLength(2);
    const one = buildDossier(cohort, { top: 1 });
    expect(one.proposals).toHaveLength(1);
    expect(one.omittedProposals).toBe(1);
    expect(renderDossierMarkdown(one)).toContain("1 further proposal(s) omitted by --top");
  });

  it("markdown states the ranking rule and links evidence", () => {
    const md = renderDossierMarkdown(
      buildDossier([attr("d", "harness", "harness:false-veto", "decisive", { evidence: [{ eventKind: "eval-graded", seq: 4, detail: "passed" }] })]),
    );
    expect(md).toContain(RANKING_RULE);
    expect(md).toContain("## 1. harness:false-veto");
    expect(md).toContain("/traces/d.jsonl runId=d [decisive]");
    expect(md).toContain("eval-graded#4: passed");
  });
});

// ── Disk fixtures: real traces through the command and the CLI entry ────────

const line = (o: Record<string, unknown>): string => JSON.stringify(o);
const run = (runId: string, provider: string, tail: Record<string, unknown>[]): string =>
  [
    line({ kind: "run-started", runId, iter: -1, seq: 0, timestamp: 1, task: "t", model: provider === "test" ? "test-m" : "m", provider, config: {} }),
    ...tail.map((t, i) => line({ runId, iter: -1, seq: i + 1, timestamp: 2 + i, ...t })),
  ].join("\n") + "\n";
const completed = (status: string, terminatedBy: string, success: boolean) =>
  ({ kind: "run-completed", status, terminatedBy, totalTokens: 0, totalCostUsd: 0, durationMs: 1, outcome: { status: success ? "completed" : "failed", success, terminatedBy, provenance: "model-final", verdict: null, answerSatisfied: null } });
const graded = (passed: boolean) =>
  ({ kind: "eval-graded", score: passed ? 1 : 0, passed, threshold: 1, checks: [{ name: "check", passed }], grader: "verifiable", taskId: "t" });

const cohortDir = join(tmp, "cohort");
mkdirSync(join(cohortDir, "cell"), { recursive: true });
const pathFalseVeto = join(cohortDir, "cell", "A.jsonl");
writeFileSync(pathFalseVeto, run("A", "ollama", [completed("failure", "harness_synthesis", true), graded(true)]));
writeFileSync(join(cohortDir, "cell", "B.jsonl"), run("B", "ollama", [completed("success", "end_turn", true), graded(true)]));
writeFileSync(join(cohortDir, "C.jsonl"), run("C", "test", [completed("success", "end_turn", true), graded(false)]));
const pathStrategy1 = join(cohortDir, "S1.jsonl");
const pathStrategy2 = join(cohortDir, "S2.jsonl");
copyFileSync(join(TRACE_FIXTURES, "conformance-i1-strategy-config-refused.jsonl"), pathStrategy1);
copyFileSync(join(TRACE_FIXTURES, "conformance-i1-strategy-synthesis-failed.jsonl"), pathStrategy2);
const pathGuidance = join(cohortDir, "G.jsonl");
copyFileSync(EXAMPLE, pathGuidance);

const emptyDir = join(tmp, "empty");
mkdirSync(emptyDir);
const noHarnessDir = join(tmp, "no-harness");
mkdirSync(noHarnessDir);
writeFileSync(join(noHarnessDir, "C.jsonl"), run("C", "test", [completed("success", "end_turn", true), graded(false)]));
writeFileSync(join(noHarnessDir, "B.jsonl"), run("B", "ollama", [completed("success", "end_turn", true), graded(true)]));

const captured = async (fn: () => Promise<void>): Promise<string> => {
  const spy = spyOn(console, "log").mockImplementation(() => {});
  try {
    await fn();
    return spy.mock.calls.map((c) => String(c[0])).join("\n");
  } finally {
    spy.mockRestore();
  }
};

interface JsonDossier {
  readonly dirs: readonly string[];
  readonly summary: { readonly runs: number; readonly excluded: { readonly unattributed: number } };
  readonly proposals: readonly {
    readonly rank: number;
    readonly reason: string;
    readonly runs: number;
    readonly evidence: readonly { readonly path: string; readonly runId: string }[];
  }[];
}
const parse = (s: string): JsonDossier => JSON.parse(s) as JsonDossier;

describe("rax-diagnose dossier", () => {
  it("ranks harness reasons from a real cohort and links evidence to real paths and runIds", async () => {
    const d = parse(await captured(() => dossierCommand(cohortDir, { json: true })));
    const reasons = d.proposals.map((p) => p.reason);
    expect(reasons).toContain("harness:false-veto");
    expect(reasons).toContain("harness:strategy-error");
    expect(d.proposals.map((p) => p.rank)).toEqual(d.proposals.map((_, i) => i + 1));
    const veto = d.proposals.find((p) => p.reason === "harness:false-veto");
    expect(veto?.evidence).toEqual([expect.objectContaining({ path: pathFalseVeto, runId: "A" })]);
    const strat = d.proposals.find((p) => p.reason === "harness:strategy-error");
    expect(strat?.runs).toBe(2);
    expect(strat?.evidence.map((e) => e.path).sort()).toEqual([pathStrategy1, pathStrategy2]);
    // C (synthetic, unattributed failure) is excluded and counted.
    expect(d.summary.excluded.unattributed).toBeGreaterThanOrEqual(1);
    expect(d.summary.runs).toBe(6);
  });

  it("--real leaves out the synthetic trace", async () => {
    const all = parse(await captured(() => dossierCommand(cohortDir, { json: true })));
    const real = parse(await captured(() => dossierCommand(cohortDir, { json: true, real: true })));
    expect(real.summary.runs).toBe(all.summary.runs - 1);
  });

  it("--top limits proposals", async () => {
    const d = parse(await captured(() => dossierCommand(cohortDir, { json: true, top: 1 })));
    expect(d.proposals).toHaveLength(1);
  });

  it("markdown output is the default and names the ranked reasons", async () => {
    const md = await captured(() => dossierCommand(cohortDir));
    expect(md).toContain("# Harness improvement dossier");
    expect(md).toContain("## 1. ");
    expect(md).toContain(pathFalseVeto);
    expect(md).toContain("No lift is claimed");
  });

  it("an empty directory and a directory with no harness failures print an empty dossier and valid JSON", async () => {
    for (const dir of [emptyDir, noHarnessDir]) {
      const md = await captured(() => dossierCommand(dir));
      expect(md).toContain("No harness-attributable failures.");
      const d = parse(await captured(() => dossierCommand(dir, { json: true })));
      expect(d.proposals).toEqual([]);
    }
  });

  it("a missing directory is a typed TraceNotFoundError; a file path too", async () => {
    await expect(dossierCommand(join(tmp, "nope"))).rejects.toBeInstanceOf(TraceNotFoundError);
    await expect(dossierCommand(pathFalseVeto)).rejects.toBeInstanceOf(TraceNotFoundError);
  });

  it("a non-positive or fractional --top is a DiagnoseUsageError", async () => {
    for (const top of [0, -1, 1.5, Number.NaN]) {
      await expect(dossierCommand(cohortDir, { top })).rejects.toBeInstanceOf(DiagnoseUsageError);
    }
  });

  it("CLI entry: --json --top prints the dossier; a missing dir exits 1 with the message", () => {
    const ok = spawnSync("bun", [CLI, "dossier", cohortDir, "--json", "--top=1"], { encoding: "utf8" });
    expect(ok.status).toBe(0);
    const d = parse(ok.stdout);
    expect(d.proposals).toHaveLength(1);
    expect(d.dirs).toEqual([cohortDir]);
    const md = spawnSync("bun", [CLI, "dossier", noHarnessDir], { encoding: "utf8" });
    expect(md.status).toBe(0);
    expect(md.stdout).toContain("No harness-attributable failures.");
    const bad = spawnSync("bun", [CLI, "dossier", join(tmp, "nope")], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("not found or not a directory");
    const badTop = spawnSync("bun", [CLI, "dossier", cohortDir, "--top=abc"], { encoding: "utf8" });
    expect(badTop.status).toBe(1);
    expect(badTop.stderr).toContain("--top must be a positive integer");
  });
});

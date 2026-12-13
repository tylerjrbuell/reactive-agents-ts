// Run: bun test apps/cli/tests/eval-gate.test.ts --timeout 15000
import { afterAll, afterEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_LIFT_POLICY,
  emptyLedger,
  recordGateOutcome,
  type LiftPolicy,
} from "@reactive-agents/benchmarks";
import { evalRunsToGateReport, type EvalRun } from "@reactive-agents/eval";
import { decideExitCode, gateLedgerParams, runEvalGate } from "../src/commands/eval-gate.js";
import { parseEvalRunArgs, runEval } from "../src/commands/eval.js";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ra-cli-eval-gate-"));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

class ExitCalled extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

interface Captured {
  readonly out: string[];
  readonly err: string[];
  readonly exit: Mock<typeof process.exit>;
  restore(): void;
}

let activeCapture: Captured | undefined;

function capture(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    out.push(args.join(" "));
  });
  const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    err.push(args.join(" "));
  });
  const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitCalled(typeof code === "number" ? code : 0);
  }) as typeof process.exit);
  activeCapture = {
    out,
    err,
    exit,
    restore() {
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
    },
  };
  return activeCapture;
}

afterEach(() => {
  activeCapture?.restore();
  activeCapture = undefined;
});

function verdict(decision: "default-on" | "opt-in" | "reject", tiersCovered: number) {
  return {
    decision,
    perTier: [],
    aggregate: { liftPp: 0, tokenOverheadPct: 0, billedTokenOverheadPct: 0, tiersCovered },
    partial: false,
    rationale: "",
    baselineVariantId: "b",
    candidateVariantId: "c",
  };
}

function makeEvalRun(
  agentConfig: string,
  scores: ReadonlyArray<{ readonly caseId: string; readonly accuracy: number; readonly tokensUsed: number }>,
): EvalRun {
  const results = scores.map((s) => ({
    caseId: s.caseId,
    timestamp: new Date("2026-12-12T00:00:00.000Z"),
    agentConfig,
    scores: [{ dimension: "accuracy", score: s.accuracy }],
    overallScore: s.accuracy,
    actualOutput: `answer for ${s.caseId}`,
    latencyMs: 25,
    costUsd: 0.0002,
    tokensUsed: s.tokensUsed,
    stepsExecuted: 1,
    passed: s.accuracy >= 0.7,
  }));
  const avg = results.reduce((sum, r) => sum + r.overallScore, 0) / Math.max(1, results.length);
  return {
    id: crypto.randomUUID(),
    suiteId: "my-byo-suite",
    timestamp: new Date("2026-12-12T00:00:00.000Z"),
    agentConfig,
    results,
    summary: {
      totalCases: results.length,
      passed: results.filter((r) => r.passed).length,
      failed: results.filter((r) => !r.passed).length,
      avgScore: avg,
      avgLatencyMs: 25,
      totalCostUsd: 0.0002 * results.length,
      dimensionAverages: { accuracy: avg },
    },
  };
}

async function expectExit(task: Promise<void>): Promise<number> {
  try {
    await task;
    return 0;
  } catch (err) {
    if (err instanceof ExitCalled) return err.code;
    throw err;
  }
}

describe("gateLedgerParams: ledger records the scored token leg", () => {
  const v = {
    ...verdict("opt-in", 2),
    aggregate: { liftPp: 5, tokenOverheadPct: 10, billedTokenOverheadPct: 50, tiersCovered: 2 },
  };
  const params = (policy: LiftPolicy) =>
    gateLedgerParams({
      id: "e1",
      createdAt: "2026-12-01T00:00:00.000Z",
      weakness: "w",
      hypothesis: "h",
      policy,
      verdict: v,
    });

  it("--token-leg raw --ledger records the raw overhead", () => {
    const ledger = recordGateOutcome(emptyLedger(), params({ ...DEFAULT_LIFT_POLICY, tokenLeg: "raw" }));
    expect(ledger.entries[0]?.tokenOverheadPct).toBe(10);
  }, 15000);

  it("default policy records the billed overhead", () => {
    const ledger = recordGateOutcome(emptyLedger(), params(DEFAULT_LIFT_POLICY));
    expect(ledger.entries[0]?.tokenOverheadPct).toBe(50);
  }, 15000);
});

describe("decideExitCode", () => {
  it("exits 1 on reject", () => {
    expect(decideExitCode(verdict("reject", 2))).toBe(1);
  }, 15000);
  it("exits 0 on default-on", () => {
    expect(decideExitCode(verdict("default-on", 2))).toBe(0);
  }, 15000);
  it("exits 0 on opt-in", () => {
    expect(decideExitCode(verdict("opt-in", 2))).toBe(0);
  }, 15000);
  it("exits 2 when no tiers were comparable (bad variant ids / empty report)", () => {
    expect(decideExitCode(verdict("opt-in", 0))).toBe(2);
  }, 15000);
  it("exits 2 (not 1) when the mechanism never fired: an A/A reject measures nothing", () => {
    expect(decideExitCode(verdict("reject", 2), 0)).toBe(2);
    expect(decideExitCode(verdict("reject", 2), 3)).toBe(1);
  }, 15000);
});

describe("BYO rax eval gate (C4 unified report & CLI output)", () => {
  it("passes (exit 0) with human-readable receipt when candidate improves over baseline EvalRun files", async () => {
    const dir = makeTempDir();
    const basePath = join(dir, "baseline.json");
    const candPath = join(dir, "candidate.json");
    writeFileSync(
      basePath,
      JSON.stringify(
        makeEvalRun("v1", [
          { caseId: "c1", accuracy: 0.75, tokensUsed: 100 },
          { caseId: "c2", accuracy: 0.8, tokensUsed: 120 },
        ]),
      ),
    );
    writeFileSync(
      candPath,
      JSON.stringify(
        makeEvalRun("v2", [
          { caseId: "c1", accuracy: 0.9, tokensUsed: 105 },
          { caseId: "c2", accuracy: 0.9, tokensUsed: 120 },
        ]),
      ),
    );

    const cap = capture();
    const code = await expectExit(
      runEvalGate(["gate", "--baseline", basePath, "--candidate", candPath]),
    );
    expect(code).toBe(0);
    const stdout = cap.out.join("\n");
    expect(stdout).toContain("LIFT GATE · v2 vs v1");
    expect(stdout).toContain("DECISION: DEFAULT-ON");
  }, 15000);

  it("fails (exit 1) and emits valid JSON with --json when candidate regresses", async () => {
    const dir = makeTempDir();
    const basePath = join(dir, "baseline.json");
    const candPath = join(dir, "candidate.json");
    writeFileSync(
      basePath,
      JSON.stringify(
        makeEvalRun("v1", [
          { caseId: "c1", accuracy: 0.95, tokensUsed: 100 },
          { caseId: "c2", accuracy: 0.9, tokensUsed: 100 },
        ]),
      ),
    );
    writeFileSync(
      candPath,
      JSON.stringify(
        makeEvalRun("v2", [
          { caseId: "c1", accuracy: 0.5, tokensUsed: 100 },
          { caseId: "c2", accuracy: 0.55, tokensUsed: 100 },
        ]),
      ),
    );

    const cap = capture();
    const code = await expectExit(
      runEvalGate(["gate", "--baseline", basePath, "--candidate", candPath, "--json"]),
    );
    expect(code).toBe(1);
    const payload = JSON.parse(cap.out.join("\n")) as {
      schemaVersion: number;
      passed: boolean;
      exitCode: number;
      verdict: { decision: string; baselineVariantId: string; candidateVariantId: string };
    };
    expect(payload.schemaVersion).toBe(1);
    expect(payload.passed).toBe(false);
    expect(payload.exitCode).toBe(1);
    expect(payload.verdict.decision).toBe("reject");
    expect(payload.verdict.baselineVariantId).toBe("v1");
    expect(payload.verdict.candidateVariantId).toBe("v2");
  }, 15000);

  it("supports unified EvalGateReport JSON with --report and --json", async () => {
    const dir = makeTempDir();
    const reportPath = join(dir, "unified-report.json");
    const report = evalRunsToGateReport([
      makeEvalRun("base", [
        { caseId: "c1", accuracy: 0.7, tokensUsed: 100 },
        { caseId: "c2", accuracy: 0.7, tokensUsed: 100 },
      ]),
      makeEvalRun("cand", [
        { caseId: "c1", accuracy: 0.9, tokensUsed: 105 },
        { caseId: "c2", accuracy: 0.9, tokensUsed: 105 },
      ]),
    ]);
    writeFileSync(reportPath, JSON.stringify(report, null, 2));

    const cap = capture();
    const code = await expectExit(
      runEvalGate([
        "gate",
        "--report",
        reportPath,
        "--baseline",
        "base",
        "--candidate",
        "cand",
        "--metric",
        "accuracy",
        "--min-tiers",
        "1",
        "--min-runs",
        "1",
        "--json",
      ]),
    );
    expect(code).toBe(0);
    const payload = JSON.parse(cap.out.join("\n")) as {
      passed: boolean;
      verdict: { decision: string; aggregate: { liftPp: number } };
    };
    expect(payload.passed).toBe(true);
    expect(payload.verdict.aggregate.liftPp).toBeCloseTo(20, 4);
  }, 15000);

  it("supports live BYO suite gating (--suite + --baseline) and rax eval run --output", async () => {
    const dir = makeTempDir();
    const suitePath = join(dir, "suite.json");
    const baselinePath = join(dir, "baseline.json");
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(
      suitePath,
      JSON.stringify({
        id: "cli-byo-suite",
        name: "CLI BYO Suite",
        description: "End-to-end test suite",
        cases: [
          { id: "c1", name: "Math", input: "What is 2+2?", expectedOutput: "4" },
          { id: "c2", name: "Capital", input: "Capital of France?", expectedOutput: "Paris" },
        ],
        dimensions: ["accuracy"],
      }),
    );

    // parseEvalRunArgs accepts --output
    expect(parseEvalRunArgs(["run", "--suite", suitePath, "--output", baselinePath])).toEqual({
      suitePath,
      provider: "test",
      agentConfig: "default",
      outputPath: baselinePath,
    });

    // 1. Run baseline and save via --output
    const runCap = capture();
    const runCode = await expectExit(
      runEval(["run", "--suite", suitePath, "--provider", "test", "--agent", "v1", "--output", baselinePath]),
    );
    expect(runCode).toBe(0);
    runCap.restore();
    activeCapture = undefined;

    const saved = JSON.parse(readFileSync(baselinePath, "utf8")) as { suiteId: string; agentConfig: string };
    expect(saved.suiteId).toBe("cli-byo-suite");
    expect(saved.agentConfig).toBe("v1");

    // 2. Gate candidate live against saved baseline with --json and --ledger
    const gateCap = capture();
    const gateCode = await expectExit(
      runEvalGate([
        "gate",
        "--suite",
        suitePath,
        "--baseline",
        baselinePath,
        "--provider",
        "test",
        "--agent",
        "v2",
        "--ledger",
        ledgerPath,
        "--json",
      ]),
    );
    expect(gateCode).toBe(0);
    const payload = JSON.parse(gateCap.out.join("\n")) as {
      passed: boolean;
      exitCode: number;
      verdict: { decision: string; aggregate: { tiersCovered: number } };
    };
    expect(payload.passed).toBe(true);
    expect(payload.exitCode).toBe(0);
    expect(payload.verdict.aggregate.tiersCovered).toBe(1);

    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as { entries: unknown[] };
    expect(ledger.entries).toHaveLength(1);
  }, 15000);
});

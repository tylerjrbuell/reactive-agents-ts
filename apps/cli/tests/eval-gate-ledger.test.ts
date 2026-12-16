// Run: bun test apps/cli/tests/eval-gate-ledger.test.ts --timeout 15000
// GH #359: `rax eval gate --ledger` must never save after a failed ledger load.
// Every test writes into a temp dir; the repo's committed ledger is only read.
import { afterAll, afterEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import * as benchmarks from "@reactive-agents/benchmarks";
import {
  evalRunsToGateReport,
  GateLedgerLoadError,
  loadGateLedger,
  recordGateOutcome as recordEvalGateOutcome,
  emptyGateLedger,
  type EvalRun,
} from "@reactive-agents/eval";
import { recordBenchLedgerEntry, recordEvalLedgerEntry, runEvalGate } from "../src/commands/eval-gate.js";
import { runEvalLedger } from "../src/commands/eval-ledger.js";

const COMMITTED_LEDGER = join(
  import.meta.dir,
  "../../../wiki/Research/Harness-Reports/improvement-ledger.json",
);

const tmpDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ra-cli-eval-gate-ledger-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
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
  restore(): void;
}
let active: Captured | undefined;
function capture(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out.push(a.join(" "));
  });
  const error = spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    err.push(a.join(" "));
  });
  const exit: Mock<typeof process.exit> = spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitCalled(typeof code === "number" ? code : 0);
  }) as typeof process.exit);
  active = {
    out,
    err,
    restore() {
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
    },
  };
  return active;
}
afterEach(() => {
  active?.restore();
  active = undefined;
});

async function exitCodeOf(task: Promise<void>): Promise<number> {
  try {
    await task;
    return 0;
  } catch (err) {
    if (err instanceof ExitCalled) return err.code;
    throw err;
  }
}

function makeEvalRun(agentConfig: string, accuracy: number): EvalRun {
  const results = ["c1", "c2"].map((caseId) => ({
    caseId,
    timestamp: new Date("2026-12-12T00:00:00.000Z"),
    agentConfig,
    scores: [{ dimension: "accuracy", score: accuracy }],
    overallScore: accuracy,
    actualOutput: `answer for ${caseId}`,
    latencyMs: 25,
    costUsd: 0.0002,
    tokensUsed: 100,
    stepsExecuted: 1,
    passed: accuracy >= 0.7,
  }));
  return {
    id: crypto.randomUUID(),
    suiteId: "ledger-guard-suite",
    timestamp: new Date("2026-12-12T00:00:00.000Z"),
    agentConfig,
    results,
    summary: {
      totalCases: 2,
      passed: accuracy >= 0.7 ? 2 : 0,
      failed: accuracy >= 0.7 ? 0 : 2,
      avgScore: accuracy,
      avgLatencyMs: 25,
      totalCostUsd: 0.0004,
      dimensionAverages: { accuracy },
    },
  };
}

/** Three ways to reach the ledger step, one per ledger branch of `runEvalGate`. */
interface GatePath {
  readonly name: string;
  /** Writes the gate inputs into `dir` and returns the argv ahead of `--ledger <path>`. */
  setup(dir: string): string[];
}

const GATE_PATHS: ReadonlyArray<GatePath> = [
  {
    name: "eval path: BYO EvalRun files",
    setup(dir) {
      const base = join(dir, "base.json");
      const cand = join(dir, "cand.json");
      writeFileSync(base, JSON.stringify(makeEvalRun("v1", 0.5)));
      writeFileSync(cand, JSON.stringify(makeEvalRun("v2", 0.9)));
      return ["gate", "--baseline", base, "--candidate", cand, "--json"];
    },
  },
  {
    name: "eval path: --report EvalGateReport",
    setup(dir) {
      const reportPath = join(dir, "report.json");
      writeFileSync(reportPath, JSON.stringify(evalRunsToGateReport([makeEvalRun("base", 0.7), makeEvalRun("cand", 0.9)])));
      return [
        "gate", "--report", reportPath, "--baseline", "base", "--candidate", "cand",
        "--metric", "accuracy", "--min-tiers", "1", "--min-runs", "1", "--json",
      ];
    },
  },
  {
    name: "benchmarks path: --report SessionReport",
    setup(dir) {
      const reportPath = join(dir, "session.json");
      writeFileSync(
        reportPath,
        JSON.stringify({ sessionId: "s-1", sessionVersion: "1", gitSha: "abc", models: [], taskReports: [] }),
      );
      return ["gate", "--report", reportPath, "--baseline", "base", "--candidate", "cand", "--json"];
    },
  },
];

const BAD_LEDGERS: ReadonlyArray<{ readonly label: string; readonly text: string }> = [
  { label: "corrupt JSON", text: '{"version": 1, "entries": [{"id": ' },
  { label: "wrong shape (entries not an array)", text: '{"version":1,"entries":"nope"}' },
  { label: "wrong shape (entry missing fields)", text: '{"version":1,"entries":[{"id":"only-an-id"}]}' },
];

describe("rax eval gate --ledger: a failed ledger load never leads to a save", () => {
  for (const gatePath of GATE_PATHS) {
    for (const bad of BAD_LEDGERS) {
      it(`${gatePath.name} refuses a ${bad.label} ledger and leaves its bytes unchanged`, async () => {
        const dir = makeTempDir();
        const argv = gatePath.setup(dir);
        const ledgerPath = join(dir, "ledger.json");
        writeFileSync(ledgerPath, bad.text, "utf8");
        const before = readFileSync(ledgerPath);

        const cap = capture();
        const code = await exitCodeOf(runEvalGate([...argv, "--ledger", ledgerPath]));

        expect(code).toBe(1);
        expect(cap.err.join("\n")).toContain(ledgerPath);
        expect(Buffer.compare(readFileSync(ledgerPath), before)).toBe(0);
      }, 15000);
    }

    it(`${gatePath.name} appends to a valid ledger and creates a missing one`, async () => {
      const dir = makeTempDir();
      const argv = gatePath.setup(dir);
      const seeded = recordEvalGateOutcome(emptyGateLedger(), {
        id: "seed",
        createdAt: "2026-12-01T00:00:00.000Z",
        weakness: "w",
        hypothesis: "h",
        metric: "accuracy",
        verdict: {
          decision: "opt-in",
          aggregate: { liftPp: 3, tokenOverheadPct: 1, billedTokenOverheadPct: 1, tiersCovered: 1 },
          rationale: "seed",
          baselineVariantId: "b",
          candidateVariantId: "c",
        },
      });
      const validPath = join(dir, "valid.json");
      writeFileSync(validPath, JSON.stringify(seeded, null, 2));
      const missingPath = join(dir, "nested", "missing.json");

      capture();
      await exitCodeOf(runEvalGate([...argv, "--ledger", validPath]));
      await exitCodeOf(runEvalGate([...argv, "--ledger", missingPath]));

      const valid = JSON.parse(readFileSync(validPath, "utf8")) as { entries: Array<{ id: string }> };
      expect(valid.entries).toHaveLength(2);
      expect(valid.entries[0]?.id).toBe("seed");
      const created = JSON.parse(readFileSync(missingPath, "utf8")) as { entries: unknown[] };
      expect(created.entries).toHaveLength(1);
    }, 15000);
  }

  it("--json keeps stdout parseable and the ledger error on stderr when the ledger load fails", async () => {
    const dir = makeTempDir();
    const argv = GATE_PATHS[0]!.setup(dir);
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(ledgerPath, "not json", "utf8");

    const cap = capture();
    const code = await exitCodeOf(runEvalGate([...argv, "--ledger", ledgerPath]));

    expect(code).toBe(1);
    expect(() => JSON.parse(cap.out.join("\n"))).not.toThrow();
    expect(cap.err.join("\n")).toContain("invalid JSON");
  }, 15000);
});

describe("recordEvalLedgerEntry / recordBenchLedgerEntry", () => {
  const params = {
    id: "e1",
    createdAt: "2026-12-16T00:00:00.000Z",
    weakness: "w",
    hypothesis: "h",
    metric: "accuracy",
    verdict: {
      decision: "opt-in" as const,
      perTier: [],
      aggregate: { liftPp: 4, tokenOverheadPct: 1, billedTokenOverheadPct: 1, tiersCovered: 1 },
      partial: false,
      rationale: "r",
      baselineVariantId: "b",
      candidateVariantId: "c",
    },
  };

  it("eval recorder fails with a typed GateLedgerLoadError and does not write", async () => {
    const dir = makeTempDir();
    const path = join(dir, "ledger.json");
    writeFileSync(path, "{broken", "utf8");
    const result = await Effect.runPromise(Effect.either(recordEvalLedgerEntry(path, params)));
    expect(result._tag).toBe("Left");
    if (result._tag === "Left") {
      expect(result.left).toBeInstanceOf(GateLedgerLoadError);
      expect((result.left as GateLedgerLoadError).path).toBe(path);
    }
    expect(readFileSync(path, "utf8")).toBe("{broken");
  });

  it("benchmarks recorder runs eval's strict load first, so benchmarks' lenient loader cannot empty the ledger", async () => {
    const dir = makeTempDir();
    const path = join(dir, "ledger.json");
    writeFileSync(path, '{"version":1,"entries":"nope"}', "utf8");
    // Premise: benchmarks' own loader swallows this file into an empty ledger.
    expect((await benchmarks.loadLedger(path)).entries).toHaveLength(0);

    const result = await Effect.runPromise(Effect.either(recordBenchLedgerEntry(path, benchmarks, params)));
    expect(result._tag).toBe("Left");
    expect(readFileSync(path, "utf8")).toBe('{"version":1,"entries":"nope"}');
  });
});

describe("rax eval ledger: a bad ledger is reported, not printed as empty", () => {
  it("exits 1 naming the path for a corrupt ledger", async () => {
    const dir = makeTempDir();
    const path = join(dir, "ledger.json");
    writeFileSync(path, "{broken", "utf8");
    const cap = capture();
    const code = await exitCodeOf(runEvalLedger(["--path", path]));
    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain(path);
    expect(cap.out.join("\n")).not.toContain("no entries");
  });

  it("prints a missing ledger as empty and the committed ledger without error", async () => {
    const cap = capture();
    expect(await exitCodeOf(runEvalLedger(["--path", join(makeTempDir(), "absent.json")]))).toBe(0);
    expect(await exitCodeOf(runEvalLedger(["--path", COMMITTED_LEDGER]))).toBe(0);
    expect(cap.out.join("\n")).toContain("no entries");
  });
});

describe("guard accepts the committed ledger (pins eval schema drift)", () => {
  it("eval's strict loader loads every committed entry", async () => {
    const committed = JSON.parse(readFileSync(COMMITTED_LEDGER, "utf8")) as { entries: unknown[] };
    const loaded = await Effect.runPromise(loadGateLedger(COMMITTED_LEDGER));
    expect(loaded.entries).toHaveLength(committed.entries.length);
    expect(loaded.entries.length).toBeGreaterThan(0);
  });
});

describe("writer parity: underpowered books inconclusive and never pins", () => {
  const underpowered = {
    decision: "underpowered" as const,
    perTier: [],
    aggregate: { liftPp: 1.04, tokenOverheadPct: 5, billedTokenOverheadPct: 5, tiersCovered: 1 },
    partial: false,
    rationale: "not enough runs",
    baselineVariantId: "b",
    candidateVariantId: "c",
  };
  const base = { id: "p1", createdAt: "2026-12-16T00:00:00.000Z", weakness: "w", hypothesis: "h", metric: "accuracy" };

  it("eval's recordGateOutcome", () => {
    const entry = recordEvalGateOutcome(emptyGateLedger(), { ...base, verdict: underpowered }).entries[0];
    expect(entry?.status).toBe("inconclusive");
    expect(entry?.regressionBaseline).toBeUndefined();
  });

  it("benchmarks' recordGateOutcome", () => {
    const entry = benchmarks.recordGateOutcome(benchmarks.emptyLedger(), {
      ...base,
      metric: benchmarks.DEFAULT_LIFT_POLICY.metric,
      verdict: underpowered,
    }).entries[0];
    expect(entry?.status).toBe("inconclusive");
    expect(entry?.regressionBaseline).toBeUndefined();
  });
});

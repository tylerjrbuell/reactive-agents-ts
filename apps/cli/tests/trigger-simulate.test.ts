import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RunStoreLive,
  RunStoreService,
  STIMULUS_OUTCOMES,
  type RecordStimulusEvaluatedInput,
} from "@reactive-agents/runtime";
import {
  collectStimulusEvaluations,
  formatSimulationSummary,
  parseSinceWindow,
  runTrigger,
} from "../src/commands/trigger.js";

const tempDirs: string[] = [];

function makeTempDb(name: string = "runs.db"): string {
  const dir = mkdtempSync(join(tmpdir(), "rax-trigger-sim-"));
  tempDirs.push(dir);
  return join(dir, name);
}

async function seedEvaluations(
  dbPath: string,
  entries: readonly RecordStimulusEvaluatedInput[],
): Promise<void> {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* RunStoreService;
      for (const entry of entries) {
        yield* store.recordStimulusEvaluated(entry);
      }
    }).pipe(Effect.provide(RunStoreLive(dbPath))),
  );
}

async function captureRunTrigger(args: string[]): Promise<{
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | string | undefined;
}> {
  const out: string[] = [];
  const err: string[] = [];
  const prevExitCode = process.exitCode;
  process.exitCode = 0;

  const logSpy = spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    out.push(parts.map(String).join(" "));
  });
  const errSpy = spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    err.push(parts.map(String).join(" "));
  });

  try {
    await runTrigger(args);
    return {
      stdout: out.join("\n"),
      stderr: err.join("\n"),
      exitCode: process.exitCode,
    };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    process.exitCode = prevExitCode ?? 0;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("parseSinceWindow", () => {
  const fixedNow = 1_700_000_000_000;

  test("parses ms, s, m, h, d integer and decimal durations", () => {
    expect(parseSinceWindow("500ms", fixedNow)).toBe(fixedNow - 500);
    expect(parseSinceWindow("60s", fixedNow)).toBe(fixedNow - 60_000);
    expect(parseSinceWindow("30m", fixedNow)).toBe(fixedNow - 30 * 60_000);
    expect(parseSinceWindow("24h", fixedNow)).toBe(fixedNow - 24 * 3_600_000);
    expect(parseSinceWindow("7d", fixedNow)).toBe(fixedNow - 7 * 86_400_000);
    expect(parseSinceWindow("1.5h", fixedNow)).toBe(fixedNow - 1.5 * 3_600_000);
    expect(parseSinceWindow("  2h  ", fixedNow)).toBe(fixedNow - 2 * 3_600_000);
  });

  test("throws on invalid or non-positive durations", () => {
    for (const bad of ["", "0h", "-5m", "24", "24w", "abc", "1.2.3h"]) {
      expect(() => parseSinceWindow(bad, fixedNow)).toThrow();
    }
  });
});

describe("rax trigger simulate", () => {
  test("handles empty history in both human and --json modes", async () => {
    const dbPath = makeTempDb();
    await seedEvaluations(dbPath, []);

    const human = await captureRunTrigger(["simulate", "--db", dbPath]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("No StimulusEvaluated facts matched");
    expect(human.stdout).toContain("total evaluated");
    expect(human.stdout).toContain("0");

    const jsonRes = await captureRunTrigger(["simulate", "--db", dbPath, "--json"]);
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as Record<string, unknown>;
    expect(parsed.totalEvaluated).toBe(0);
    expect(parsed.wouldFire).toBe(0);
    expect(parsed.byRule).toEqual([]);
    expect(parsed.byEntity).toEqual([]);
    expect(parsed.dbPaths).toEqual([dbPath]);
  });

  test("counts and renders all 7 StimulusOutcome kinds", async () => {
    const dbPath = makeTempDb();
    const now = Date.now();
    await seedEvaluations(
      dbPath,
      STIMULUS_OUTCOMES.map((outcome, index) => ({
        evaluationId: `eval-${index + 1}`,
        ruleId: index % 2 === 0 ? "rule-pr" : "rule-cron",
        entityKey: `repo/pr#${index + 1}`,
        stateHash: `hash-${index + 1}`,
        outcome,
        reason: `reason-for-${outcome}`,
        timestamp: now - (STIMULUS_OUTCOMES.length - index) * 1000,
      })),
    );

    const human = await captureRunTrigger(["simulate", "--db", dbPath]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("Trigger Simulation");
    expect(human.stdout).toContain("By Rule");
    expect(human.stdout).toContain("By Entity");
    expect(human.stdout).toContain("rule-pr");
    expect(human.stdout).toContain("rule-cron");
    expect(human.stdout).toContain("Samples");
    expect(human.stdout).toContain("reason-for-fired");
    for (const label of [
      "total evaluated",
      "fired",
      "deduped",
      "debounced",
      "edge_suppressed",
      "precheck_skipped",
      "quiet_hours_deferred",
      "cancelled",
    ]) {
      expect(human.stdout).toContain(label);
    }

    const jsonRes = await captureRunTrigger(["simulate", "--db", dbPath, "--json"]);
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      totalEvaluated: number;
      wouldFire: number;
      deduped: number;
      debounced: number;
      edgeSuppressed: number;
      precheckSkipped: number;
      quietHoursDeferred: number;
      cancelled: number;
      byRule: Array<{ key: string }>;
    };
    expect(parsed.totalEvaluated).toBe(7);
    expect(parsed.wouldFire).toBe(1);
    expect(parsed.deduped).toBe(1);
    expect(parsed.debounced).toBe(1);
    expect(parsed.edgeSuppressed).toBe(1);
    expect(parsed.precheckSkipped).toBe(1);
    expect(parsed.quietHoursDeferred).toBe(1);
    expect(parsed.cancelled).toBe(1);
    expect(parsed.byRule.map((r) => r.key)).toEqual(["rule-cron", "rule-pr"]);
  });

  test("filters by --rule <id>", async () => {
    const dbPath = makeTempDb();
    const now = Date.now();
    await seedEvaluations(dbPath, [
      {
        evaluationId: "r1-1",
        ruleId: "rule-a",
        entityKey: "e-1",
        stateHash: "h-1",
        outcome: "fired",
        reason: "fired a",
        timestamp: now - 2000,
      },
      {
        evaluationId: "r2-1",
        ruleId: "rule-b",
        entityKey: "e-2",
        stateHash: "h-2",
        outcome: "deduped",
        reason: "deduped b",
        timestamp: now - 1000,
      },
    ]);

    const jsonRes = await captureRunTrigger([
      "simulate",
      "--db",
      dbPath,
      "--rule",
      "rule-a",
      "--json",
    ]);
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      ruleId: string;
      totalEvaluated: number;
      wouldFire: number;
      deduped: number;
      byRule: Array<{ key: string }>;
    };
    expect(parsed.ruleId).toBe("rule-a");
    expect(parsed.totalEvaluated).toBe(1);
    expect(parsed.wouldFire).toBe(1);
    expect(parsed.deduped).toBe(0);
    expect(parsed.byRule.map((r) => r.key)).toEqual(["rule-a"]);
  });

  test("filters by --since <window> and rejects invalid durations", async () => {
    const dbPath = makeTempDb();
    const now = Date.now();
    await seedEvaluations(dbPath, [
      {
        evaluationId: "old-1",
        ruleId: "rule-a",
        entityKey: "e-old",
        stateHash: "h-old",
        outcome: "deduped",
        reason: "old event",
        timestamp: now - 3 * 86_400_000, // 3 days ago
      },
      {
        evaluationId: "recent-1",
        ruleId: "rule-a",
        entityKey: "e-new",
        stateHash: "h-new",
        outcome: "fired",
        reason: "recent event",
        timestamp: now - 30 * 60_000, // 30 minutes ago
      },
    ]);

    const filtered = await captureRunTrigger([
      "simulate",
      "--db",
      dbPath,
      "--since",
      "24h",
      "--json",
    ]);
    expect(filtered.exitCode).toBe(0);
    const parsed = JSON.parse(filtered.stdout) as {
      since: string;
      sinceMs: number;
      totalEvaluated: number;
      wouldFire: number;
      deduped: number;
    };
    expect(parsed.since).toBe("24h");
    expect(typeof parsed.sinceMs).toBe("number");
    expect(parsed.totalEvaluated).toBe(1);
    expect(parsed.wouldFire).toBe(1);
    expect(parsed.deduped).toBe(0);

    const invalid = await captureRunTrigger(["simulate", "--db", dbPath, "--since", "bad"]);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain("Invalid --since duration");
  });

  test("replays deterministically across repeated invocations", async () => {
    const dbPath = makeTempDb();
    const now = Date.now();
    await seedEvaluations(dbPath, [
      {
        evaluationId: "det-2",
        ruleId: "rule-x",
        entityKey: "k-2",
        stateHash: "h-2",
        outcome: "edge_suppressed",
        reason: "unchanged",
        timestamp: now - 1000,
      },
      {
        evaluationId: "det-1",
        ruleId: "rule-x",
        entityKey: "k-1",
        stateHash: "h-1",
        outcome: "fired",
        reason: "passed gates",
        timestamp: now - 1000,
      },
    ]);

    const first = await captureRunTrigger(["simulate", "--db", dbPath, "--json"]);
    const second = await captureRunTrigger(["simulate", "--db", dbPath, "--json"]);
    expect(first.stdout).toBe(second.stdout);

    const events = await collectStimulusEvaluations([dbPath]);
    expect(events.map((e) => e.evaluationId)).toEqual(["det-1", "det-2"]);

    const summary = formatSimulationSummary(JSON.parse(first.stdout), { dbPaths: [dbPath] });
    expect(summary).toContain("rule-x");
  });

  test("reports errors for unknown subcommand, missing --db file, and missing flag values", async () => {
    const unknownSub = await captureRunTrigger(["bogus"]);
    expect(unknownSub.exitCode).toBe(1);
    expect(unknownSub.stderr).toContain("Unknown trigger subcommand");

    const missingDb = await captureRunTrigger([
      "simulate",
      "--db",
      "/tmp/nonexistent-rax-trigger-db-12345.db",
    ]);
    expect(missingDb.exitCode).toBe(1);
    expect(missingDb.stderr).toContain("RunStore database not found");

    const missingRule = await captureRunTrigger(["simulate", "--rule"]);
    expect(missingRule.exitCode).toBe(1);
    expect(missingRule.stderr).toContain("--rule requires");

    const help = await captureRunTrigger(["simulate", "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("Usage: rax trigger simulate");
  });
});

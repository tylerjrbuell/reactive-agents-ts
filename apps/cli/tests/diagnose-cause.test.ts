import { describe, test, expect, spyOn, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIAGNOSE_SUBCOMMANDS, runDiagnose } from "../src/commands/diagnose.js";

const capture = async (argv: string[]): Promise<string> => {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    lines.push(a.join(" "));
  });
  try {
    await runDiagnose(argv);
  } finally {
    spy.mockRestore();
  }
  return lines.join("\n");
};

const writeJsonl = (path: string, events: readonly Record<string, unknown>[]): void => {
  writeFileSync(path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
};

const baseStart = (runId: string, model: string): Record<string, unknown> => ({
  kind: "run-started",
  runId,
  timestamp: 1_700_000_000_000,
  iter: -1,
  seq: 1,
  task: "test task",
  model,
  provider: "test",
  config: {},
});

const baseComplete = (runId: string, seq: number): Record<string, unknown> => ({
  kind: "run-completed",
  runId,
  timestamp: 1_700_000_001_000,
  iter: 1,
  seq,
  status: "success",
  output: "done",
  totalTokens: 100,
  totalCostUsd: 0,
  durationMs: 1000,
});

describe("rax diagnose cause", () => {
  test("help lists the cause subcommand", async () => {
    expect(await capture(["--help"])).toContain("cause <runId|path>");
  });

  test("cause --all <dir> --json delegates to cohort mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rax-cause-"));
    try {
      writeFileSync(join(dir, "empty.jsonl"), "");
      const out = JSON.parse(await capture(["cause", "--all", dir, "--json"])) as { dirs: string[]; tally: { total: number } };
      expect(out.dirs).toEqual([dir]);
      expect(out.tally.total).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cause without a target throws a usage error", async () => {
    await expect(runDiagnose(["cause"])).rejects.toThrow(/cause requires a runId or path/);
  });
});

interface LintJsonOutput {
  readonly target: string;
  readonly strict: boolean;
  readonly totalRuns: number;
  readonly cleanRuns: number;
  readonly errorCount: number;
  readonly warnCount: number;
  readonly topClusters: readonly {
    readonly ruleId: string;
    readonly model: string;
    readonly severity: string;
    readonly affectedRuns: number;
    readonly affectedModels: number;
    readonly impact: number;
    readonly sampleRunIds: readonly string[];
  }[];
  readonly reports: readonly {
    readonly runId: string;
    readonly model: string;
    readonly clean: boolean;
    readonly errorCount: number;
    readonly warnCount: number;
  }[];
}

describe("rax diagnose lint", () => {
  afterEach(() => {
    process.exitCode = 0;
  });

  test("DIAGNOSE_SUBCOMMANDS and help include lint", async () => {
    expect(DIAGNOSE_SUBCOMMANDS).toContain("lint");
    expect(await capture(["--help"])).toContain("lint <trace-file-or-dir>");
  });

  test("clean trace file exits 0 and prints text and --json shapes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rax-lint-clean-"));
    const file = join(dir, "clean.jsonl");
    try {
      writeJsonl(file, [baseStart("run-clean", "test-model"), baseComplete("run-clean", 2)]);

      const text = await capture(["lint", file]);
      expect(process.exitCode).toBe(0);
      expect(text).toContain("1 run(s), 1 clean, 0 error(s), 0 warn(s)");
      expect(text).toContain("All traces passed invariant checks.");

      const jsonOut = JSON.parse(await capture(["lint", file, "--json"])) as LintJsonOutput;
      expect(process.exitCode).toBe(0);
      expect(jsonOut.target).toBe(file);
      expect(jsonOut.strict).toBe(false);
      expect(jsonOut.totalRuns).toBe(1);
      expect(jsonOut.cleanRuns).toBe(1);
      expect(jsonOut.errorCount).toBe(0);
      expect(jsonOut.warnCount).toBe(0);
      expect(jsonOut.topClusters).toEqual([]);
      expect(jsonOut.reports).toHaveLength(1);
      expect(jsonOut.reports[0]?.clean).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("defective trace file sets exit code 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rax-lint-err-"));
    const file = join(dir, "defective.jsonl");
    try {
      writeJsonl(file, [
        baseStart("run-err", "qwen3:8b"),
        {
          kind: "tool-call-end",
          runId: "run-err",
          timestamp: 1_700_000_000_500,
          iter: 1,
          seq: 2,
          toolName: "shell-execute",
          ok: true,
          result: { exitCode: 2, stderr: "syntax error" },
        },
        baseComplete("run-err", 3),
      ]);

      const text = await capture(["lint", file]);
      expect(process.exitCode).toBe(1);
      expect(text).toContain("1 error(s)");
      expect(text).toContain("shell-error-marked-ok");

      const jsonOut = JSON.parse(await capture(["lint", file, "--json"])) as LintJsonOutput;
      expect(process.exitCode).toBe(1);
      expect(jsonOut.errorCount).toBe(1);
      expect(jsonOut.cleanRuns).toBe(0);
      expect(jsonOut.topClusters[0]?.ruleId).toBe("shell-error-marked-ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("warn-only trace exits 0 without --strict and 1 with --strict", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rax-lint-warn-"));
    const file = join(dir, "warn.jsonl");
    try {
      writeJsonl(file, [
        baseStart("run-warn", "claude-sonnet-4"),
        {
          kind: "tool-call-end",
          runId: "run-warn",
          timestamp: 1_700_000_000_500,
          iter: 1,
          seq: 2,
          toolName: "file-read",
          args: {},
          ok: false,
          error: "missing path",
        },
        baseComplete("run-warn", 3),
      ]);

      const nonStrict = JSON.parse(await capture(["lint", file, "--json"])) as LintJsonOutput;
      expect(process.exitCode).toBe(0);
      expect(nonStrict.errorCount).toBe(0);
      expect(nonStrict.warnCount).toBe(1);
      expect(nonStrict.strict).toBe(false);

      const strictOut = JSON.parse(await capture(["lint", file, "--json", "--strict"])) as LintJsonOutput;
      expect(process.exitCode).toBe(1);
      expect(strictOut.strict).toBe(true);
      expect(strictOut.warnCount).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("directory of traces recursively lints and clusters topClusters in --json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rax-lint-dir-"));
    const nested = join(dir, "nested");
    try {
      mkdirSync(nested, { recursive: true });
      writeJsonl(join(dir, "a-clean.jsonl"), [baseStart("run-a", "model-a"), baseComplete("run-a", 2)]);
      writeJsonl(join(nested, "b-err.jsonl"), [
        baseStart("run-b", "model-a"),
        {
          kind: "tool-call-end",
          runId: "run-b",
          timestamp: 1_700_000_000_500,
          iter: 1,
          seq: 2,
          toolName: "shell-execute",
          ok: true,
          result: { exitCode: 124, stderr: "timed out" },
        },
        baseComplete("run-b", 3),
      ]);
      writeJsonl(join(nested, "c-err.jsonl"), [
        baseStart("run-c", "model-a"),
        {
          kind: "tool-call-end",
          runId: "run-c",
          timestamp: 1_700_000_000_500,
          iter: 1,
          seq: 2,
          toolName: "shell-execute",
          ok: true,
          result: { exitCode: 2, stderr: "failed" },
        },
        baseComplete("run-c", 3),
      ]);
      writeFileSync(join(dir, "ignored.txt"), "not a trace\n");

      const jsonOut = JSON.parse(await capture(["lint", dir, "--json"])) as LintJsonOutput;
      expect(process.exitCode).toBe(1);
      expect(jsonOut.totalRuns).toBe(3);
      expect(jsonOut.cleanRuns).toBe(1);
      expect(jsonOut.errorCount).toBe(2);
      expect(jsonOut.topClusters).toHaveLength(1);
      expect(jsonOut.topClusters[0]).toEqual({
        ruleId: "shell-error-marked-ok",
        model: "model-a",
        severity: "error",
        affectedRuns: 2,
        affectedModels: 1,
        impact: 6,
        sampleRunIds: ["run-b", "run-c"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("lint without a target throws a usage error", async () => {
    await expect(runDiagnose(["lint"])).rejects.toThrow(/lint requires a trace file or directory/);
  });
});

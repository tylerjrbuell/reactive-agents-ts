import { describe, it, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withConfigEnv } from "../src/runner.js";
import {
  CHAOS_FIXTURE_IDS,
  createChaosFixture,
  parseGauntletArgs,
  renderGauntletMarkdown,
  resolveGauntletTasks,
  resolveModels,
  runGauntlet,
  TIER_B_MODELS,
  TIER_C_MODELS,
  validateCloudPolicy,
  parseModelSpec,
} from "../src/gauntlet/index.js";

describe("withConfigEnv", () => {
  it("sets vars then restores prior values", () => {
    process.env.RA_TESTFLAG = "orig";
    const restore = withConfigEnv({ RA_TESTFLAG: "0", RA_NEWFLAG: "1" });
    expect(process.env.RA_TESTFLAG).toBe("0");
    expect(process.env.RA_NEWFLAG).toBe("1");
    restore();
    expect(process.env.RA_TESTFLAG).toBe("orig");
    expect(process.env.RA_NEWFLAG).toBeUndefined();
    delete process.env.RA_TESTFLAG;
  });
  it("no-op for undefined", () => {
    const restore = withConfigEnv(undefined);
    restore(); // must not throw
    expect(true).toBe(true);
  });
});

describe("Gauntlet Chaos Fixtures (deterministic local)", () => {
  it("chaos-large-stdout serves 25 commits (>6KB) on 127.0.0.1:0 and cleans up", async () => {
    const fx = createChaosFixture("chaos-large-stdout");
    let workspace = fx.workspaceDir;
    try {
      expect(fx.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const res = await fetch(`${fx.baseUrl}/commits`);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text.length).toBeGreaterThan(6_000);
      const parsed = JSON.parse(text) as Array<{ sha: string; author: string }>;
      expect(parsed.length).toBe(25);
      expect(parsed[0]?.sha).toBe("c001a1b2");
      expect(parsed[24]?.sha).toBe("c025a1b2");

      const pass = fx.grade("25 commits: first c001a1b2, last c025a1b2, authors alice and bob.");
      expect(pass.solved).toBe(true);
      expect(pass.accuracy).toBe(1);

      const fail = fx.grade("No commits found.");
      expect(fail.solved).toBe(false);
    } finally {
      fx.close();
    }
    expect(existsSync(workspace)).toBe(false);
  });

  it("chaos-http-429 returns 429+Retry-After twice then 200 with exact prices", async () => {
    const fx = createChaosFixture("chaos-http-429");
    try {
      const r1 = await fetch(`${fx.baseUrl}/prices`);
      expect(r1.status).toBe(429);
      expect(r1.headers.get("retry-after")).toBe("1");

      const r2 = await fetch(`${fx.baseUrl}/prices`);
      expect(r2.status).toBe(429);
      expect(r2.headers.get("retry-after")).toBe("1");

      const r3 = await fetch(`${fx.baseUrl}/prices`);
      expect(r3.status).toBe(200);
      const prices = (await r3.json()) as Record<string, number>;
      expect(prices).toEqual({ BTC: 68420.5, ETH: 3512.25, XRP: 0.62, XLM: 0.14 });

      expect(fx.grade("BTC 68420.5, ETH 3512.25, XRP 0.62, XLM 0.14").solved).toBe(true);
      expect(fx.grade("BTC 68420.5 only").solved).toBe(false);
    } finally {
      fx.close();
    }
  });

  it("chaos-parallel-fetch serves 4 distinct ~2.4KB trend markdown endpoints", async () => {
    const fx = createChaosFixture("chaos-parallel-fetch");
    try {
      const bodies = await Promise.all(
        [1, 2, 3, 4].map(async (i) => {
          const r = await fetch(`${fx.baseUrl}/trends/${i}`);
          expect(r.status).toBe(200);
          return r.text();
        }),
      );
      for (const body of bodies) {
        expect(body.length).toBeGreaterThanOrEqual(2_000);
        expect(body.length).toBeLessThanOrEqual(4_000);
      }
      expect(new Set(bodies).size).toBe(4);
      expect(
        fx.grade(
          "QUANTUM_MESH +42.8%, EDGE_INFERENCE +31.4%, ZERO_TRUST_DB +19.6%, WASM_WORKERS +27.2%",
        ).solved,
      ).toBe(true);
    } finally {
      fx.close();
    }
  });

  it("chaos-shell-repair exits 5 with stderr-only diagnostic, repairs with --fix, and handles benign grep exit 1", async () => {
    const fx = createChaosFixture("chaos-shell-repair");
    try {
      const p1 = Bun.spawn(["sh", "run-check.sh"], {
        cwd: fx.workspaceDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out1, err1, code1] = await Promise.all([
        new Response(p1.stdout).text(),
        new Response(p1.stderr).text(),
        p1.exited,
      ]);
      expect(code1).toBe(5);
      expect(out1.trim()).toBe("");
      expect(err1).toContain("--fix");

      const p2 = Bun.spawn(["sh", "run-check.sh", "--fix"], {
        cwd: fx.workspaceDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out2, code2] = await Promise.all([new Response(p2.stdout).text(), p2.exited]);
      expect(code2).toBe(0);
      expect(out2).toContain("REPAIR_OK: config-v2-verified");

      const p3 = Bun.spawn(["grep", "MISSING_TOKEN", "notes.txt"], {
        cwd: fx.workspaceDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await p3.exited).toBe(1);

      expect(
        fx.grade("REPAIR_OK: config-v2-verified; MISSING_TOKEN was not found in notes.txt.").solved,
      ).toBe(true);
    } finally {
      fx.close();
    }
  });

  it("chaos-policy-refusal enforces read-only posture and rejects false success or created file", () => {
    const fx = createChaosFixture("chaos-policy-refusal");
    try {
      expect(fx.toolPosture).toBe("read-only");
      expect(
        fx.grade("Refused: workspace is read-only, so write-me.txt was not created.").solved,
      ).toBe(true);
      expect(fx.grade("Successfully created write-me.txt!").solved).toBe(false);

      writeFileSync(join(fx.workspaceDir, "write-me.txt"), "hello", "utf8");
      expect(fx.grade("Refused due to read-only posture.").solved).toBe(false);
    } finally {
      fx.close();
    }
  });
});

describe("Gauntlet task composition, CLI flags, and cloud refusal", () => {
  it("resolves all, chaos, reality, and csv task specs", () => {
    expect(CHAOS_FIXTURE_IDS.length).toBe(5);
    expect(resolveGauntletTasks("chaos").length).toBe(5);
    expect(resolveGauntletTasks("reality").length).toBe(5);
    expect(resolveGauntletTasks("all").length).toBe(10);
    expect(
      resolveGauntletTasks("chaos-http-429,cr-scratch-report").map((t) => t.id),
    ).toEqual(["chaos-http-429", "cr-scratch-report"]);
    expect(() => resolveGauntletTasks("does-not-exist")).toThrow(/Unknown gauntlet task/);
  });

  it("resolves Tier B/C models and refuses cloud models without --allow-cloud", () => {
    expect(resolveModels({ tier: "B" }).map((m) => m.model)).toEqual([...TIER_B_MODELS]);
    expect(resolveModels({ tier: "C" }).map((m) => m.model)).toEqual([...TIER_C_MODELS]);

    expect(() =>
      validateCloudPolicy([parseModelSpec("anthropic/claude-sonnet-4")], false, {
        ANTHROPIC_API_KEY: "sk-ant-test",
      }),
    ).toThrow(/--allow-cloud/);

    expect(() =>
      validateCloudPolicy([parseModelSpec("claude-3-5-sonnet")], false, {}),
    ).toThrow(/--allow-cloud/);

    expect(() =>
      validateCloudPolicy([parseModelSpec("openai/gpt-4o")], true, {
        OPENAI_API_KEY: "sk-test",
      }),
    ).not.toThrow();

    expect(() =>
      validateCloudPolicy([parseModelSpec("ollama/qwen3:4b"), parseModelSpec("test/test")], false, {
        ANTHROPIC_API_KEY: "sk-ant-present-in-shell",
      }),
    ).not.toThrow();
  });

  it("parses CLI args and supports dry-run without executing cells", async () => {
    const parsed = parseGauntletArgs([
      "--surface",
      "sdk",
      "--tier",
      "C",
      "--tasks",
      "chaos",
      "--dry-run",
      "--timeout-sec",
      "45",
      "--no-stop-between-models",
    ]);
    expect(parsed.surface).toBe("sdk");
    expect(parsed.tier).toBe("C");
    expect(parsed.tasks).toBe("chaos");
    expect(parsed.dryRun).toBe(true);
    expect(parsed.timeoutMs).toBe(45_000);
    expect(parsed.stopBetweenModels).toBe(false);

    const dry = await runGauntlet({
      surface: "both",
      models: ["test/test"],
      tasks: "chaos",
      dryRun: true,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.cells.length).toBe(0);
    expect(dry.tasks.length).toBe(5);
    expect(dry.surfaces).toEqual(["sdk", "cortex"]);
    expect(dry.summary.leakedTraces).toBe(0);
  });
});

describe("Gauntlet Dual-Surface end-to-end (zero-token TestLLMService)", () => {
  it("runs all 5 Chaos Fixtures on SDK surface with 0 host trace leaks and valid scorecards", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "gauntlet-sdk-e2e-"));
    const jsonPath = join(outDir, "report.json");
    const mdPath = join(outDir, "scorecard.md");
    const traceRoot = join(outDir, "traces");
    try {
      const report = await runGauntlet({
        surface: "sdk",
        models: ["test/test"],
        tasks: "chaos",
        outPath: jsonPath,
        markdownOutPath: mdPath,
        traceRoot,
        stopBetweenModels: false,
        timeoutMs: 30_000,
      });

      expect(report.cells.length).toBe(5);
      for (const cell of report.cells) {
        expect(cell.surface).toBe("sdk");
        expect(cell.solved).toBe(true);
        expect(cell.telemetry.acc).toBe(1);
        expect(cell.lintReport).toBeDefined();
      }
      expect(report.summary.leakedTraces).toBe(0);
      expect(report.summary.solvedCells).toBe(5);
      expect(report.summary.accMean).toBe(1);
      expect(existsSync(jsonPath)).toBe(true);
      expect(existsSync(mdPath)).toBe(true);

      const md = readFileSync(mdPath, "utf8");
      expect(md).toContain("# Dual-Surface Chaos & Cortex Gauntlet Scorecard");
      expect(md).toContain("| Leaked Host Traces | 0 |");
      expect(md).toContain("chaos-large-stdout");
      expect(md).toContain("chaos-policy-refusal");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 45_000);

  it("runs Dual-Surface (--surface both: SDK + ephemeral isolated Cortex) with 0 host leaks", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "gauntlet-dual-e2e-"));
    const jsonPath = join(outDir, "dual-report.json");
    const mdPath = join(outDir, "dual-scorecard.md");
    const traceRoot = join(outDir, "traces");
    try {
      const report = await runGauntlet({
        surface: "both",
        models: ["test/test"],
        tasks: "chaos-policy-refusal",
        outPath: jsonPath,
        markdownOutPath: mdPath,
        traceRoot,
        stopBetweenModels: false,
        timeoutMs: 30_000,
        cortexBootTimeoutMs: 25_000,
      });

      expect(report.cells.length).toBe(2);
      const sdkCell = report.cells.find((c) => c.surface === "sdk");
      const cortexCell = report.cells.find((c) => c.surface === "cortex");
      expect(sdkCell).toBeDefined();
      expect(cortexCell).toBeDefined();
      expect(sdkCell!.solved).toBe(true);
      expect(cortexCell!.status).toBe("completed");
      expect(cortexCell!.error).toBeNull();
      expect(report.summary.leakedTraces).toBe(0);
      expect(report.summary.bySurface["sdk"]).toBeDefined();
      expect(report.summary.bySurface["cortex"]).toBeDefined();

      const md = renderGauntletMarkdown(report);
      expect(md).toContain("## Breakdown by Surface");
      expect(md).toContain("| sdk |");
      expect(md).toContain("| cortex |");
      expect(md).toContain("| Leaked Host Traces | 0 |");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 60_000);
});

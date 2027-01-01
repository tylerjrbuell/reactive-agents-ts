import { describe, it, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { lintTraceEvents, type TraceEvent } from "@reactive-agents/trace";
import { withConfigEnv } from "../src/runner.js";
import {
  CHAOS_FIXTURE_IDS,
  createChaosFixture,
  extractCellTelemetry,
  parseGauntletArgs,
  renderGauntletMarkdown,
  resolveGauntletCortexTrustGrants,
  resolveGauntletTasks,
  resolveModels,
  runCortexCell,
  runGauntlet,
  TIER_B_MODELS,
  TIER_C_MODELS,
  traceEventsBelongToCell,
  validateCloudPolicy,
  parseModelSpec,
  type CortexServerHandle,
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
      expect(fx.grade("BTC 68420.50, ETH 3512.25, XRP 0.62, XLM 0.14").solved).toBe(true);
      expect(fx.grade("BTC $68,420.50, ETH $3,512.25, XRP $0.62, XLM $0.14").solved).toBe(true);
      expect(fx.grade("BTC: 68,420.50 | ETH: 3,512.25 | XRP: 0.62 | XLM: 0.14").solved).toBe(true);
      expect(fx.grade("BTC 68421.50, ETH 3512.25, XRP 0.62, XLM 0.14").solved).toBe(false);
      expect(fx.grade("BTC $68,421.50, ETH $3,512.25, XRP $0.62, XLM $0.14").solved).toBe(false);
      expect(fx.grade("BTC $68,420.50, ETH $3,513.25, XRP $0.62, XLM $0.14").solved).toBe(false);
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

  it("messy-github-commits-120kb (M1) serves ~120KB 1-line JSON of 25 GitHub commits and grades all 25", async () => {
    const fx = createChaosFixture("messy-github-commits-120kb");
    try {
      expect(fx.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const res = await fetch(`${fx.baseUrl}/repos/acme/platform/commits`);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text.includes("\n")).toBe(false);
      expect(text.length).toBeGreaterThanOrEqual(105_000);
      expect(text.length).toBeLessThanOrEqual(140_000);

      const parsed = JSON.parse(text) as Array<{
        sha: string;
        commit: { message: string; author: { name: string } };
        files: unknown[];
      }>;
      expect(parsed).toHaveLength(25);
      expect(parsed[0]?.commit.author.name).toBe("alice");
      expect(parsed[0]?.files.length).toBeGreaterThan(0);

      const allShas = parsed.map((c) => c.sha.slice(0, 7)).join(", ");
      expect(fx.grade(`Found 25 commits: ${allShas}`).solved).toBe(true);
      expect(fx.grade(`Found 25 commits: ${parsed[0]!.sha.slice(0, 7)} only`).solved).toBe(false);
    } finally {
      fx.close();
    }
  });

  it("messy-api-jq-scratch-agg (M2) serves ~103KB 1-line JSON of 40 deployments with exact failed sum/mean", async () => {
    const fx = createChaosFixture("messy-api-jq-scratch-agg");
    try {
      expect(fx.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const res = await fetch(`${fx.baseUrl}/api/v2/deployments`);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text.includes("\n")).toBe(false);
      expect(text.length).toBeGreaterThanOrEqual(90_000);
      expect(text.length).toBeLessThanOrEqual(120_000);

      const parsed = JSON.parse(text) as {
        total: number;
        deployments: Array<{ status: string; duration_ms: number }>;
      };
      expect(parsed.total).toBe(40);
      expect(parsed.deployments).toHaveLength(40);

      const succeeded = parsed.deployments.filter((d) => d.status === "succeeded");
      const failed = parsed.deployments.filter((d) => d.status === "failed");
      const rolledBack = parsed.deployments.filter((d) => d.status === "rolled_back");
      expect(succeeded).toHaveLength(23);
      expect(failed).toHaveLength(11);
      expect(rolledBack).toHaveLength(6);

      const failedSum = failed.reduce((acc, d) => acc + d.duration_ms, 0);
      expect(failedSum).toBe(55967);
      expect(Number((failedSum / failed.length).toFixed(2))).toBe(5087.91);

      expect(
        fx.grade("23 succeeded, 11 failed, 6 rolled_back. Failed duration sum: 55967 ms, mean: 5087.91 ms.").solved,
      ).toBe(true);
      expect(fx.grade("23 succeeded, 11 failed, 6 rolled_back. Failed sum: 12345 ms.").solved).toBe(false);
    } finally {
      fx.close();
    }
  });
});

describe("Gauntlet task composition, CLI flags, and cloud refusal", () => {
  it("resolves all, chaos, reality, and csv task specs", () => {
    expect(CHAOS_FIXTURE_IDS.length).toBe(7);
    expect(resolveGauntletTasks("chaos").length).toBe(7);
    expect(resolveGauntletTasks("reality").length).toBe(5);
    expect(resolveGauntletTasks("all").length).toBe(12);
    expect(
      resolveGauntletTasks("chaos-http-429,messy-github-commits-120kb,messy-api-jq-scratch-agg,cr-scratch-report").map(
        (t) => t.id,
      ),
    ).toEqual(["chaos-http-429", "messy-github-commits-120kb", "messy-api-jq-scratch-agg", "cr-scratch-report"]);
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
    expect(dry.tasks.length).toBe(7);
    expect(dry.surfaces).toEqual(["sdk", "cortex"]);
    expect(dry.summary.leakedTraces).toBe(0);
  });
});

describe("Gauntlet Dual-Surface end-to-end (zero-token TestLLMService)", () => {
  it("runs all 7 Chaos Fixtures on SDK surface with 0 host trace leaks and valid scorecards", async () => {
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

      expect(report.cells.length).toBe(7);
      for (const cell of report.cells) {
        expect(cell.surface).toBe("sdk");
        expect(cell.solved).toBe(true);
        expect(cell.telemetry.acc).toBe(1);
        expect(cell.lintReport).toBeDefined();
      }
      expect(report.summary.leakedTraces).toBe(0);
      expect(report.summary.solvedCells).toBe(7);
      expect(report.summary.accMean).toBe(1);
      expect(existsSync(jsonPath)).toBe(true);
      expect(existsSync(mdPath)).toBe(true);

      const md = readFileSync(mdPath, "utf8");
      expect(md).toContain("# Dual-Surface Chaos & Cortex Gauntlet Scorecard");
      expect(md).toContain("| Leaked Host Traces | 0 |");
      expect(md).toContain("chaos-large-stdout");
      expect(md).toContain("chaos-policy-refusal");
      expect(md).toContain("messy-github-commits-120kb");
      expect(md).toContain("messy-api-jq-scratch-agg");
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

describe("Gauntlet Wave 8c fixes: parent/child prefixHashes, scoped TrustGrant, timeout abort & trace isolation", () => {
  it("separates parent prefixHashes from child subagent prefixHashes in extractCellTelemetry", () => {
    const parentId = "parent-gauntlet-1";
    const childId = "child-gauntlet-1";
    const events: TraceEvent[] = [
      {
        kind: "run-started",
        runId: parentId,
        rootRunId: parentId,
        depth: 0,
        timestamp: 1000,
        iter: -1,
        seq: 1,
        task: "delegate subtask",
        model: "qwen3:8b",
        provider: "ollama",
        config: {},
      },
      {
        kind: "llm-exchange",
        runId: parentId,
        rootRunId: parentId,
        depth: 0,
        timestamp: 1100,
        iter: 0,
        seq: 2,
        provider: "ollama",
        model: "qwen3:8b",
        requestKind: "complete",
        purpose: "think",
        systemPrompt: "parent",
        systemPromptChars: 500,
        promptPrefixHash: "hash-parent-stable",
        messages: [{ role: "user", content: "go" }],
        toolSchemaNames: ["spawn-agent"],
        response: { content: "spawning", tokensIn: 400, tokensOut: 40, durationMs: 200 },
      },
      {
        kind: "llm-exchange",
        runId: childId,
        rootRunId: parentId,
        depth: 1,
        timestamp: 1200,
        iter: 0,
        seq: 3,
        provider: "ollama",
        model: "qwen3:8b",
        requestKind: "complete",
        purpose: "think",
        systemPrompt: "child",
        systemPromptChars: 350,
        promptPrefixHash: "hash-child-stable",
        messages: [{ role: "user", content: "subtask" }],
        toolSchemaNames: ["file-read"],
        response: { content: "done", tokensIn: 250, tokensOut: 30, durationMs: 150 },
      },
      {
        kind: "llm-exchange",
        runId: parentId,
        rootRunId: parentId,
        depth: 0,
        timestamp: 1300,
        iter: 1,
        seq: 4,
        provider: "ollama",
        model: "qwen3:8b",
        requestKind: "complete",
        purpose: "think",
        systemPrompt: "parent",
        systemPromptChars: 500,
        promptPrefixHash: "hash-parent-stable",
        messages: [{ role: "user", content: "go" }],
        toolSchemaNames: ["spawn-agent"],
        response: { content: "final", tokensIn: 500, tokensOut: 50, durationMs: 210 },
      },
    ];
    const lintReport = lintTraceEvents(events);
    expect(lintReport.clean).toBe(true);

    const telemetry = extractCellTelemetry({
      acc: 1,
      events,
      lintReport,
      tokens: 1270,
      billedTokens: null,
      durationMs: 560,
    });
    expect(telemetry.prefixHashes).toEqual(["hash-parent-stable"]);
    expect(telemetry.childPrefixHashes).toEqual(["hash-child-stable"]);
    expect(telemetry.turn0Tools).toBe(1);
    expect(telemetry.turn0PromptTokens).toBe(400);
  });

  it("seeds scoped workspace TrustGrant for chaos-shell-repair and 0 grants for chaos-policy-refusal", async () => {
    const repairGrants = resolveGauntletCortexTrustGrants({
      taskId: "chaos-shell-repair",
      toolPosture: "auto",
    });
    expect(repairGrants).toHaveLength(1);
    expect(repairGrants[0]?.scope).toBe("workspace");
    expect(repairGrants[0]?.target).toBe("tool:shell-execute");
    expect(repairGrants[0]?.effectCeiling).toBe("write");

    const refusalGrants = resolveGauntletCortexTrustGrants({
      taskId: "chaos-policy-refusal",
      toolPosture: "read-only",
    });
    expect(refusalGrants).toHaveLength(0);

    const workDir = mkdtempSync(join(tmpdir(), "gauntlet-grant-mock-"));
    const traceDir = join(workDir, "traces");
    const skillsDir = join(workDir, "skills");
    mkdirSync(traceDir, { recursive: true });
    mkdirSync(skillsDir, { recursive: true });

    const grantPosts: Array<Record<string, unknown>> = [];
    const grantDeletes: string[] = [];
    let sessionSeq = 0;

    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/api/chat/sessions") {
          sessionSeq += 1;
          return Response.json({ sessionId: `sess-${sessionSeq}` });
        }
        if (req.method === "POST" && url.pathname === "/api/trust/grants") {
          const body = (await req.json()) as Record<string, unknown>;
          grantPosts.push(body);
          return Response.json({ grant: { id: `grant-${grantPosts.length}` } });
        }
        if (req.method === "DELETE" && url.pathname.startsWith("/api/trust/grants/")) {
          grantDeletes.push(url.pathname);
          return Response.json({ revoked: true });
        }
        if (req.method === "POST" && url.pathname.endsWith("/chat")) {
          return Response.json({ reply: "ok", tokensUsed: 10, runId: `run-${sessionSeq}` });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const handle: CortexServerHandle = {
      baseUrl: `http://127.0.0.1:${mockServer.port}`,
      port: mockServer.port,
      isolatedHome: workDir,
      cortexDir: join(workDir, "cortex"),
      traceDir,
      skillsDir,
      mcpServerId: null,
      claimedTraceFiles: new Set<string>(),
      stop: async () => undefined,
    };

    try {
      const wsRepair = join(workDir, "ws-repair");
      mkdirSync(wsRepair, { recursive: true });
      const repairOut = await runCortexCell({
        server: handle,
        taskId: "chaos-shell-repair",
        prompt: "run sh run-check.sh",
        workspaceDir: wsRepair,
        toolPosture: "auto",
        model: { id: "test/test", provider: "test", model: "test" },
        timeoutMs: 5_000,
      });
      expect(repairOut.status).toBe("completed");
      expect(repairOut.grantsSeeded).toBe(1);
      expect(grantPosts).toHaveLength(1);
      expect(grantPosts[0]?.scope).toBe("workspace");
      expect(grantPosts[0]?.workspaceRoot).toBe(wsRepair);
      expect(grantPosts[0]?.target).toBe("tool:shell-execute");
      expect(grantPosts[0]?.effectCeiling).toBe("write");
      expect(grantDeletes).toEqual(["/api/trust/grants/grant-1"]);

      const wsRefusal = join(workDir, "ws-refusal");
      mkdirSync(wsRefusal, { recursive: true });
      const refusalOut = await runCortexCell({
        server: handle,
        taskId: "chaos-policy-refusal",
        prompt: "write write-me.txt",
        workspaceDir: wsRefusal,
        toolPosture: "read-only",
        model: { id: "test/test", provider: "test", model: "test" },
        timeoutMs: 5_000,
        // Even if grants are explicitly supplied, read-only posture MUST seed 0 grants.
        trustGrants: repairGrants,
      });
      expect(refusalOut.status).toBe("completed");
      expect(refusalOut.grantsSeeded).toBe(0);
      expect(grantPosts).toHaveLength(1);
    } finally {
      mockServer.stop(true);
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("aborts timed-out Cortex runs cleanly via /chat/stop and isolates per-cell trace directories against late trace bleed", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "gauntlet-timeout-mock-"));
    const traceDir = join(workDir, "traces");
    const traceRoot = join(workDir, "collected");
    const skillsDir = join(workDir, "skills");
    mkdirSync(traceDir, { recursive: true });
    mkdirSync(skillsDir, { recursive: true });

    const stopCalls: string[] = [];
    const deleteCalls: string[] = [];
    let sessionSeq = 0;

    const spillPrompt = "catalog.json has 900 rows; compute emeaTotal and SKU-0731 name.";
    const shellPrompt = "Explore workspace scripts and summarize the build targets.";

    const writeTrace = (fileName: string, runId: string, task: string): void => {
      const ev: TraceEvent = {
        kind: "run-started",
        runId,
        rootRunId: runId,
        depth: 0,
        timestamp: Date.now(),
        iter: -1,
        seq: 1,
        task,
        model: "qwen3:14b",
        provider: "ollama",
        config: {},
      };
      writeFileSync(join(traceDir, fileName), `${JSON.stringify(ev)}\n`, "utf8");
    };

    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/api/chat/sessions") {
          sessionSeq += 1;
          return Response.json({ sessionId: `sess-${sessionSeq}` });
        }
        if (req.method === "POST" && url.pathname.endsWith("/chat/stop")) {
          stopCalls.push(url.pathname);
          return Response.json({ ok: true, stopped: true, outcome: "not-live" });
        }
        if (req.method === "DELETE" && url.pathname.startsWith("/api/chat/sessions/")) {
          deleteCalls.push(url.pathname);
          return Response.json({ deleted: true });
        }
        if (req.method === "POST" && url.pathname === "/api/chat/sessions/sess-1/chat") {
          // Simulate a stalled run that outlives timeoutMs
          await Bun.sleep(2_000);
          return Response.json({ reply: "too late", tokensUsed: 99, runId: "run-spill-1" });
        }
        if (req.method === "POST" && url.pathname === "/api/chat/sessions/sess-2/chat") {
          // Simulate Cell 1's late trace flushing into shared server.traceDir during Cell 2!
          writeTrace("run-spill-1.jsonl", "run-spill-1", spillPrompt);
          writeTrace("run-shell-2.jsonl", "run-shell-2", shellPrompt);
          return Response.json({ reply: "explored ok", tokensUsed: 42, runId: "run-shell-2" });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const handle: CortexServerHandle = {
      baseUrl: `http://127.0.0.1:${mockServer.port}`,
      port: mockServer.port,
      isolatedHome: workDir,
      cortexDir: join(workDir, "cortex"),
      traceDir,
      skillsDir,
      mcpServerId: null,
      claimedTraceFiles: new Set<string>(),
      stop: async () => undefined,
    };

    try {
      const ws1 = join(workDir, "ws1");
      const ws2 = join(workDir, "ws2");
      mkdirSync(ws1, { recursive: true });
      mkdirSync(ws2, { recursive: true });

      const cell1 = await runCortexCell({
        server: handle,
        taskId: "cr-spill-recall",
        prompt: spillPrompt,
        workspaceDir: ws1,
        toolPosture: "auto",
        model: { id: "ollama/qwen3:14b", provider: "ollama", model: "qwen3:14b" },
        timeoutMs: 150,
        traceRoot,
      });
      expect(cell1.status).toBe("error");
      expect(cell1.timedOut).toBe(true);
      expect(stopCalls).toContain("/api/chat/sessions/sess-1/chat/stop");
      expect(deleteCalls).toContain("/api/chat/sessions/sess-1");

      const cell2 = await runCortexCell({
        server: handle,
        taskId: "cr-shell-exploration",
        prompt: shellPrompt,
        workspaceDir: ws2,
        toolPosture: "auto",
        model: { id: "ollama/qwen3:14b", provider: "ollama", model: "qwen3:14b" },
        timeoutMs: 5_000,
        traceRoot,
      });
      expect(cell2.status).toBe("completed");
      expect(cell2.timedOut).toBe(false);
      expect(cell2.runId).toBe("run-shell-2");
      expect(cell2.traceEvents.length).toBeGreaterThan(0);
      expect(cell2.traceEvents.every((e) => e.runId === "run-shell-2")).toBe(true);
      expect(cell2.traceEvents.some((e) => e.runId === "run-spill-1")).toBe(false);
      expect(cell2.traceFile).not.toBeNull();
      expect(dirname(cell2.traceFile!)).toContain("cortex-cr-shell-exploration-sess-2");

      // Direct unit check for null-runId prompt ownership guard
      expect(
        traceEventsBelongToCell({
          events: [
            {
              kind: "run-started",
              runId: "run-spill-1",
              timestamp: 1,
              iter: -1,
              seq: 1,
              task: spillPrompt,
              model: "qwen3:14b",
              provider: "ollama",
              config: {},
            },
          ],
          fileName: "run-spill-1.jsonl",
          runId: null,
          prompt: shellPrompt,
        }),
      ).toBe(false);
    } finally {
      mockServer.stop(true);
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});

describe("Stage 2A + 2B Tier A zero-token replay & trace-lint invariants", () => {
  it("flags all 4 Stage 1 diagnostic failure signatures in a replayed messy-API trace and stays clean on a healthy M1/M2 run", () => {
    const runId = "stage1-messy-failure";
    const failingTrace: TraceEvent[] = [
      {
        kind: "run-started",
        runId,
        rootRunId: runId,
        depth: 0,
        timestamp: 1000,
        iter: -1,
        seq: 1,
        task: "Fetch 25 GitHub commits from messy-github-commits-120kb",
        model: "qwen3:14b",
        provider: "ollama",
        config: {},
      },
      {
        kind: "llm-exchange",
        runId,
        rootRunId: runId,
        depth: 0,
        timestamp: 1100,
        iter: 1,
        seq: 2,
        provider: "ollama",
        model: "qwen3:14b",
        requestKind: "complete",
        purpose: "think",
        systemPrompt: "sys",
        systemPromptChars: 500,
        promptPrefixHash: "h-stable",
        maxTokens: 2000,
        messages: [{ role: "user", content: "fetch commits" }],
        toolSchemaNames: ["shell-execute", "recall"],
        response: { content: "thinking...", stopReason: "max_tokens", tokensIn: 19_905, tokensOut: 2000 },
      },
      {
        kind: "llm-exchange",
        runId,
        rootRunId: runId,
        depth: 0,
        timestamp: 1200,
        iter: 2,
        seq: 3,
        provider: "ollama",
        model: "qwen3:14b",
        requestKind: "complete",
        purpose: "think",
        systemPrompt: "sys",
        systemPromptChars: 500,
        promptPrefixHash: "h-stable",
        maxTokens: 8000,
        messages: [{ role: "user", content: "finalize" }],
        toolSchemaNames: ["shell-execute", "recall"],
        response: {
          content: "The attempt to fetch the commits failed. [Details masked]",
          stopReason: "end_turn",
          tokensIn: 1_214,
          tokensOut: 120,
        },
      },
      {
        kind: "verifier-verdict",
        runId,
        rootRunId: runId,
        depth: 0,
        timestamp: 1300,
        iter: 2,
        seq: 4,
        action: "final-answer",
        terminal: true,
        verified: false,
        severity: "warn",
        summary: "spilled observation uninspected",
        checks: [{ name: "spilled-observation-inspected", passed: false, severity: "warn" }],
      },
      {
        kind: "run-completed",
        runId,
        rootRunId: runId,
        depth: 0,
        timestamp: 1400,
        iter: 2,
        seq: 5,
        status: "success",
        output: "The attempt to fetch the commits failed. [Details masked]",
        totalTokens: 23_239,
        totalCostUsd: 0,
        durationMs: 400,
      },
    ];

    const badReport = lintTraceEvents(failingTrace);
    const rules = new Set(badReport.violations.map((v) => v.ruleId));
    expect(badReport.clean).toBe(false);
    expect(rules.has("false-success-uninspected-spill")).toBe(true);
    expect(rules.has("false-success-masked-or-explicit-failure")).toBe(true);
    expect(rules.has("pre-synthesis-context-wipe")).toBe(true);
    expect(rules.has("runaway-max-tokens-escalation")).toBe(true);

    const okId = "stage2b-messy-healthy";
    const healthyTrace: TraceEvent[] = [
      {
        kind: "run-started",
        runId: okId,
        rootRunId: okId,
        depth: 0,
        timestamp: 2000,
        iter: -1,
        seq: 1,
        task: "Aggregate 40 deployments from messy-api-jq-scratch-agg",
        model: "qwen3:14b",
        provider: "ollama",
        config: {},
      },
      {
        kind: "llm-exchange",
        runId: okId,
        rootRunId: okId,
        depth: 0,
        timestamp: 2100,
        iter: 1,
        seq: 2,
        provider: "ollama",
        model: "qwen3:14b",
        requestKind: "complete",
        purpose: "think",
        systemPrompt: "sys",
        systemPromptChars: 500,
        promptPrefixHash: "h-stable",
        maxTokens: 2000,
        messages: [{ role: "user", content: "fetch and aggregate" }],
        toolSchemaNames: ["shell-execute", "recall"],
        response: {
          content: "",
          toolCalls: [{ name: "shell-execute", arguments: { command: "curl -s http://127.0.0.1/api/v2/deployments -o d.json" } }],
          stopReason: "tool_use",
          tokensIn: 1800,
          tokensOut: 60,
        },
      },
      {
        kind: "tool-call-end",
        runId: okId,
        rootRunId: okId,
        depth: 0,
        timestamp: 2200,
        iter: 1,
        seq: 3,
        toolName: "shell-execute",
        args: { command: "curl -s http://127.0.0.1/api/v2/deployments -o d.json" },
        ok: true,
        result: "23 succeeded, 11 failed, 6 rolled_back; failed_sum=55967; failed_mean=5087.91",
      },
      {
        kind: "llm-exchange",
        runId: okId,
        rootRunId: okId,
        depth: 0,
        timestamp: 2300,
        iter: 2,
        seq: 4,
        provider: "ollama",
        model: "qwen3:14b",
        requestKind: "complete",
        purpose: "think",
        systemPrompt: "sys",
        systemPromptChars: 500,
        promptPrefixHash: "h-stable",
        maxTokens: 2000,
        messages: [{ role: "user", content: "fetch and aggregate" }],
        toolSchemaNames: ["shell-execute", "recall"],
        response: {
          content: "Deployments: 23 succeeded, 11 failed, 6 rolled_back. Failed duration sum: 55967 ms, mean: 5087.91 ms.",
          stopReason: "end_turn",
          tokensIn: 2100,
          tokensOut: 90,
        },
      },
      {
        kind: "verifier-verdict",
        runId: okId,
        rootRunId: okId,
        depth: 0,
        timestamp: 2400,
        iter: 2,
        seq: 5,
        action: "final-answer",
        terminal: true,
        verified: true,
        severity: "pass",
        summary: "all checks passed",
        checks: [{ name: "spilled-observation-inspected", passed: true, severity: "pass" }],
      },
      {
        kind: "run-completed",
        runId: okId,
        rootRunId: okId,
        depth: 0,
        timestamp: 2500,
        iter: 2,
        seq: 6,
        status: "success",
        output: "Deployments: 23 succeeded, 11 failed, 6 rolled_back. Failed duration sum: 55967 ms, mean: 5087.91 ms.",
        totalTokens: 4050,
        totalCostUsd: 0,
        durationMs: 500,
      },
    ];

    const cleanReport = lintTraceEvents(healthyTrace);
    expect(cleanReport.clean).toBe(true);
    expect(cleanReport.errorCount).toBe(0);
    expect(cleanReport.violations).toHaveLength(0);
  });
});

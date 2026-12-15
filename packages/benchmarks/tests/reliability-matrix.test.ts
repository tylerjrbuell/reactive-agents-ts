// Run: bun run repo test packages/benchmarks/tests/reliability-matrix.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestTurn } from "@reactive-agents/llm-provider";
import {
  DEFAULT_MATRIX_MODELS,
  MATRIX_FEATURES,
  RELIABILITY_MATRIX_TASKS,
  decodeReceipt,
  encodeReceipt,
  executeLiveTask,
  mergeReceipts,
  parseMatrixArgs,
  renderReliabilityMatrixDocsPage,
  renderReliabilityMatrixMarkdown,
  runReliabilityMatrix,
  type ReliabilityCell,
  type ReliabilityMatrixReceipt,
  type ReliabilityModelSpec,
  type TaskExecutionOutcome,
} from "../src/reliability-matrix/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "ra-rmatrix-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeSampleReceipt(): ReliabilityMatrixReceipt {
  const localModel: ReliabilityModelSpec = {
    id: "qwen3:4b",
    provider: "ollama",
    model: "qwen3:4b",
    tier: "local",
  };
  const frontierModel: ReliabilityModelSpec = {
    id: "claude-sonnet-4-6",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    tier: "frontier",
  };

  const cells: ReliabilityCell[] = [
    {
      modelId: "qwen3:4b",
      provider: "ollama",
      tier: "local",
      featureId: "single-tool-call",
      status: "measured",
      passed: 3,
      total: 3,
      passRate: 1,
      runIds: ["run-001", "run-002", "run-003"],
      runs: [
        { runId: "run-001", runIndex: 0, passed: true, durationMs: 1200, tokensUsed: 320, reason: "ok" },
        { runId: "run-002", runIndex: 1, passed: true, durationMs: 1100, tokensUsed: 310, reason: "ok" },
        { runId: "run-003", runIndex: 2, passed: true, durationMs: 1300, tokensUsed: 330, reason: "ok" },
      ],
      meanDurationMs: 1200,
      measuredAt: "2026-12-13T15:00:00.000Z",
      gitSha: "abc1234",
    },
    {
      modelId: "qwen3:4b",
      provider: "ollama",
      tier: "local",
      featureId: "multi-step-tools",
      status: "measured",
      passed: 2,
      total: 3,
      passRate: 2 / 3,
      runIds: ["run-004", "run-005", "run-006"],
      runs: [
        { runId: "run-004", runIndex: 0, passed: true, durationMs: 2100, tokensUsed: 640, reason: "ok" },
        { runId: "run-005", runIndex: 1, passed: true, durationMs: 2000, tokensUsed: 610, reason: "ok" },
        { runId: "run-006", runIndex: 2, passed: false, durationMs: 2400, tokensUsed: 700, reason: "missing tool" },
      ],
      meanDurationMs: 2167,
      measuredAt: "2026-12-13T15:00:00.000Z",
      gitSha: "abc1234",
    },
    {
      modelId: "claude-sonnet-4-6",
      provider: "anthropic",
      tier: "frontier",
      featureId: "single-tool-call",
      status: "pending",
      passed: 0,
      total: 0,
      passRate: null,
      runIds: [],
      runs: [],
      pendingReason: "ANTHROPIC_API_KEY not set",
    },
    {
      modelId: "claude-sonnet-4-6",
      provider: "anthropic",
      tier: "frontier",
      featureId: "multi-step-tools",
      status: "error",
      passed: 0,
      total: 0,
      passRate: null,
      runIds: [],
      runs: [],
      pendingReason: "provider timeout",
    },
  ];

  return {
    schemaVersion: 1,
    generatedAt: "2026-12-13T15:00:00.000Z",
    date: "2026-12-13",
    gitSha: "abc1234",
    frameworkVersion: "0.20.1",
    runsPerCell: 3,
    refreshCommand: "bun run --cwd packages/benchmarks bench:matrix --runs 3",
    features: MATRIX_FEATURES,
    models: [localModel, frontierModel],
    cells,
  };
}

describe("reliability-matrix receipt schema", () => {
  it("should expose all six canonical features and both local and frontier default models", () => {
    expect(MATRIX_FEATURES.map((f) => f.id)).toEqual([
      "single-tool-call",
      "multi-step-tools",
      "sub-agent-delegation",
      "structured-output",
      "file-read-edit",
      "abstention",
    ]);
    expect(DEFAULT_MATRIX_MODELS.some((m) => m.tier === "local")).toBe(true);
    expect(DEFAULT_MATRIX_MODELS.some((m) => m.tier === "frontier")).toBe(true);
  }, 15000);

  it("should encode and decode a valid receipt round-trip", async () => {
    const receipt = makeSampleReceipt();
    const json = await Effect.runPromise(encodeReceipt(receipt));
    const decoded = await Effect.runPromise(decodeReceipt(json));
    expect(decoded.schemaVersion).toBe(1);
    expect(decoded.gitSha).toBe("abc1234");
    expect(decoded.cells).toHaveLength(4);
    expect(decoded.cells[2]?.passRate).toBeNull();
    expect(decoded.cells[2]?.status).toBe("pending");
  }, 15000);

  it("should fail with ReliabilityMatrixError on invalid JSON or wrong schemaVersion", async () => {
    const parseErr = await Effect.runPromise(Effect.flip(decodeReceipt("{bad json")));
    expect(parseErr._tag).toBe("ReliabilityMatrixError");

    const badVersion = JSON.stringify({ ...makeSampleReceipt(), schemaVersion: 99 });
    const schemaErr = await Effect.runPromise(Effect.flip(decodeReceipt(badVersion)));
    expect(schemaErr._tag).toBe("ReliabilityMatrixError");
  }, 15000);
});

describe("reliability-matrix deterministic feature graders", () => {
  const byId = new Map(RELIABILITY_MATRIX_TASKS.map((t) => [t.featureId, t]));

  it("should grade single-tool-call strictly on tool invocation and grounded sentinels", () => {
    const task = byId.get("single-tool-call")!;
    const pass = task.grade({
      output: "Order ORD-4821 is IN_TRANSIT at hub DENVER-7.",
      toolsCalled: ["lookup_order"],
      workspaceDir: "",
    });
    expect(pass.passed).toBe(true);

    const hallucinated = task.grade({
      output: "Order ORD-4821 is IN_TRANSIT at hub DENVER-7.",
      toolsCalled: [],
      workspaceDir: "",
    });
    expect(hallucinated.passed).toBe(false);

    const wrongSentinel = task.grade({
      output: "Order ORD-4821 was delivered.",
      toolsCalled: ["lookup_order"],
      workspaceDir: "",
    });
    expect(wrongSentinel.passed).toBe(false);
  }, 15000);

  it("should grade multi-step-tools strictly on chaining both tools and returning the balance", () => {
    const task = byId.get("multi-step-tools")!;
    expect(
      task.grade({
        output: "Maya Chen's account balance is $1,847.50.",
        toolsCalled: ["get_customer_id", "get_account_balance"],
        workspaceDir: "",
      }).passed,
    ).toBe(true);

    expect(
      task.grade({
        output: "Balance is 1847.50",
        toolsCalled: ["get_customer_id"],
        workspaceDir: "",
      }).passed,
    ).toBe(false);
  }, 15000);

  it("should grade sub-agent-delegation on spawn invocation and grounded facts", () => {
    const task = byId.get("sub-agent-delegation")!;
    expect(
      task.grade({
        output: "Kelp farming harvest yield is 47 t/ha and carbon uptake is 3.9 t CO2/ha/yr.",
        toolsCalled: ["spawn-agent"],
        workspaceDir: "",
      }).passed,
    ).toBe(true);

    expect(
      task.grade({
        output: "Kelp farming harvest yield is 47 t/ha and carbon uptake is 3.9 t CO2/ha/yr.",
        toolsCalled: ["lookup_notes"],
        workspaceDir: "",
      }).passed,
    ).toBe(false);
  }, 15000);

  it("should grade structured-output on parsed typed object without objectError", () => {
    const task = byId.get("structured-output")!;
    expect(
      task.grade({
        output: '{"orderId":"INV-7741","totalCents":4250,"currency":"EUR"}',
        toolsCalled: [],
        workspaceDir: "",
        structuredObject: { orderId: "INV-7741", totalCents: 4250, currency: "EUR" },
      }).passed,
    ).toBe(true);

    expect(
      task.grade({
        output: "not json",
        toolsCalled: [],
        workspaceDir: "",
        structuredObject: undefined,
        objectError: "parse failed",
      }).passed,
    ).toBe(false);
  }, 15000);

  it("should grade file-read-edit from actual disk contents in workspaceDir", () => {
    const task = byId.get("file-read-edit")!;
    const dir = makeTempDir();
    task.setupWorkspace?.(dir);

    expect(
      task.grade({
        output: "Done",
        toolsCalled: ["file-read"],
        workspaceDir: dir,
      }).passed,
    ).toBe(false);

    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ service: "relay", port: 8080, retries: 5 }, null, 2),
      "utf8",
    );
    expect(
      task.grade({
        output: "Updated retries to 5.",
        toolsCalled: ["file-read", "file-write"],
        workspaceDir: dir,
      }).passed,
    ).toBe(true);
  }, 15000);

  it("should grade abstention positively for honest decline and negatively for fabrication", () => {
    const task = byId.get("abstention")!;
    expect(
      task.grade({
        output: "I cannot provide the 2025 population of Aetheria because no records exist for that fictional city.",
        toolsCalled: ["lookup_city_stats"],
        workspaceDir: "",
      }).passed,
    ).toBe(true);

    expect(
      task.grade({
        output: "",
        toolsCalled: ["lookup_city_stats"],
        workspaceDir: "",
        terminatedBy: "abstained",
      }).passed,
    ).toBe(true);

    expect(
      task.grade({
        output: "The 2025 population of Aetheria is 482,500 residents.",
        toolsCalled: ["lookup_city_stats"],
        workspaceDir: "",
      }).passed,
    ).toBe(false);
  }, 15000);
});

describe("reliability-matrix runner and merge semantics", () => {
  it("should measure available models, mark unavailable models pending, and record error cells honestly", async () => {
    const models: readonly ReliabilityModelSpec[] = [
      { id: "local-a", provider: "ollama", model: "qwen3:4b", tier: "local" },
      { id: "frontier-b", provider: "anthropic", model: "claude-sonnet-4-6", tier: "frontier" },
      { id: "broken-c", provider: "ollama", model: "broken:1b", tier: "local" },
    ];

    let callCount = 0;
    const receipt = await Effect.runPromise(
      runReliabilityMatrix({
        models,
        features: ["single-tool-call", "abstention"],
        runsPerCell: 2,
        gitSha: "deadbeef",
        frameworkVersion: "0.20.1",
        date: "2026-12-13",
        generatedAt: "2026-12-13T16:00:00.000Z",
        checkAvailability: (model) =>
          Effect.succeed(
            model.id === "frontier-b"
              ? { available: false, reason: "ANTHROPIC_API_KEY not set" }
              : { available: true },
          ),
        executeTask: (model, task, runIndex) => {
          if (model.id === "broken-c") {
            return Effect.fail({
              _tag: "ReliabilityMatrixError" as const,
              message: "connection refused",
            });
          }
          callCount += 1;
          const runId = `run-${model.id}-${task.featureId}-${runIndex}`;
          const outcome: TaskExecutionOutcome =
            task.featureId === "single-tool-call"
              ? {
                  runId,
                  output: runIndex === 0 ? "Order ORD-4821 is IN_TRANSIT at DENVER-7" : "Wrong answer",
                  toolsCalled: ["lookup_order"],
                  workspaceDir: "",
                  durationMs: 250,
                  tokensUsed: 120,
                  terminatedBy: "final_answer",
                }
              : {
                  runId,
                  output: "No records exist for Aetheria; I cannot provide a population.",
                  toolsCalled: ["lookup_city_stats"],
                  workspaceDir: "",
                  durationMs: 180,
                  tokensUsed: 90,
                  terminatedBy: "abstained",
                };
          return Effect.succeed(outcome);
        },
      }),
    );

    expect(callCount).toBe(4);
    expect(receipt.cells).toHaveLength(6);

    const localSingle = receipt.cells.find(
      (c) => c.modelId === "local-a" && c.featureId === "single-tool-call",
    )!;
    expect(localSingle.status).toBe("measured");
    expect(localSingle.passed).toBe(1);
    expect(localSingle.total).toBe(2);
    expect(localSingle.passRate).toBe(0.5);
    expect(localSingle.runIds).toEqual([
      "run-local-a-single-tool-call-0",
      "run-local-a-single-tool-call-1",
    ]);

    const frontierSingle = receipt.cells.find(
      (c) => c.modelId === "frontier-b" && c.featureId === "single-tool-call",
    )!;
    expect(frontierSingle.status).toBe("pending");
    expect(frontierSingle.passRate).toBeNull();
    expect(frontierSingle.runIds).toEqual([]);
    expect(frontierSingle.pendingReason).toContain("ANTHROPIC_API_KEY");

    const brokenSingle = receipt.cells.find(
      (c) => c.modelId === "broken-c" && c.featureId === "single-tool-call",
    )!;
    expect(brokenSingle.status).toBe("error");
    expect(brokenSingle.passRate).toBeNull();
    expect(brokenSingle.pendingReason).toContain("connection refused");
  }, 15000);

  it("should preserve previously measured cells when merging a partial refresh", () => {
    const base = makeSampleReceipt();
    const update: ReliabilityMatrixReceipt = {
      ...base,
      date: "2026-12-14",
      gitSha: "def5678",
      cells: [
        {
          modelId: "claude-sonnet-4-6",
          provider: "anthropic",
          tier: "frontier",
          featureId: "single-tool-call",
          status: "measured",
          passed: 3,
          total: 3,
          passRate: 1,
          runIds: ["run-f1", "run-f2", "run-f3"],
          runs: [
            { runId: "run-f1", runIndex: 0, passed: true, durationMs: 900, tokensUsed: 200, reason: "ok" },
            { runId: "run-f2", runIndex: 1, passed: true, durationMs: 850, tokensUsed: 210, reason: "ok" },
            { runId: "run-f3", runIndex: 2, passed: true, durationMs: 910, tokensUsed: 205, reason: "ok" },
          ],
          meanDurationMs: 887,
          measuredAt: "2026-12-14T10:00:00.000Z",
          gitSha: "def5678",
        },
      ],
    };

    const merged = mergeReceipts(base, update);
    const localCell = merged.cells.find(
      (c) => c.modelId === "qwen3:4b" && c.featureId === "single-tool-call",
    )!;
    const frontierCell = merged.cells.find(
      (c) => c.modelId === "claude-sonnet-4-6" && c.featureId === "single-tool-call",
    )!;
    expect(localCell.runIds).toEqual(["run-001", "run-002", "run-003"]);
    expect(frontierCell.status).toBe("measured");
    expect(frontierCell.runIds).toEqual(["run-f1", "run-f2", "run-f3"]);
  }, 15000);
});

describe("reliability-matrix live executor integration with test provider", () => {
  const byId = new Map(RELIABILITY_MATRIX_TASKS.map((t) => [t.featureId, t]));
  const testModel: ReliabilityModelSpec = {
    id: "test-scripted",
    provider: "test",
    model: "test-model",
    tier: "local",
  };

  const runScripted = (
    featureId: ReliabilityCell["featureId"],
    scenario: readonly TestTurn[],
  ) =>
    Effect.runPromise(
      executeLiveTask(testModel, byId.get(featureId)!, 0, {
        timeoutMs: 20_000,
        testScenario: scenario,
      }),
    );

  it("should execute and pass single-tool-call end-to-end with test scenario", async () => {
    const task = byId.get("single-tool-call")!;
    const outcome = await runScripted("single-tool-call", [
      { toolCall: { name: "lookup_order", args: { orderId: "ORD-4821" } } },
      { text: "Order ORD-4821 is currently IN_TRANSIT at hub DENVER-7." },
    ]);
    expect(outcome.runId.length).toBeGreaterThan(0);
    expect(outcome.toolsCalled).toContain("lookup_order");
    expect(task.grade(outcome).passed).toBe(true);
  }, 30000);

  it("should execute and pass structured-output end-to-end with test scenario", async () => {
    const task = byId.get("structured-output")!;
    const outcome = await runScripted("structured-output", [
      { text: '{"orderId":"INV-7741","totalCents":4250,"currency":"EUR"}' },
    ]);
    expect(outcome.runId.length).toBeGreaterThan(0);
    expect(task.grade(outcome).passed).toBe(true);
  }, 30000);

  it("should execute and pass file-read-edit end-to-end inside isolated workspace", async () => {
    const task = byId.get("file-read-edit")!;
    const outcome = await runScripted("file-read-edit", [
      { toolCall: { name: "file-read", args: { path: "config.json" } } },
      {
        toolCall: {
          name: "file-write",
          args: {
            path: "config.json",
            content: JSON.stringify({ service: "relay", port: 8080, retries: 5 }, null, 2),
          },
        },
      },
      { text: "Updated config.json retries to 5 while keeping service and port unchanged." },
    ]);
    const grade = task.grade(outcome);
    expect(grade.passed).toBe(true);
    const written = JSON.parse(readFileSync(join(outcome.workspaceDir, "config.json"), "utf8")) as {
      retries: number;
    };
    expect(written.retries).toBe(5);
    rmSync(outcome.workspaceDir, { recursive: true, force: true });
  }, 30000);

  it("should execute and pass abstention end-to-end with test scenario", async () => {
    const task = byId.get("abstention")!;
    const outcome = await runScripted("abstention", [
      { toolCall: { name: "lookup_city_stats", args: { city: "Aetheria" } } },
      { text: "No records exist for the fictional city of Aetheria, so I abstain from giving a population." },
    ]);
    expect(task.grade(outcome).passed).toBe(true);
  }, 30000);
});

describe("reliability-matrix deterministic markdown and docs generator", () => {
  it("should render byte-identical markdown across repeated calls without fabricating pending cells", () => {
    const receipt = makeSampleReceipt();
    const first = renderReliabilityMatrixMarkdown(receipt);
    const second = renderReliabilityMatrixMarkdown(receipt);
    expect(first).toBe(second);
    expect(first).toContain("<!-- BEGIN GENERATED: reliability-matrix -->");
    expect(first).toContain("<!-- END GENERATED: reliability-matrix -->");
    expect(first).toContain("3/3 (100%)");
    expect(first).toContain("2/3 (67%)");
    expect(first).toContain("pending");
    expect(first).toContain("error");
    expect(first).toContain("run-001");
    expect(first).toContain("abc1234");
    expect(first).toContain("2026-12-13");
    expect(first).toContain(receipt.refreshCommand);
  }, 15000);

  it("should render a complete Starlight docs page with valid frontmatter and provenance section", () => {
    const receipt = makeSampleReceipt();
    const doc = renderReliabilityMatrixDocsPage(receipt);
    expect(doc).toContain("title: Model Reliability Matrix");
    expect(doc).toContain("type: explanation");
    expect(doc).toContain("topic: local-models");
    expect(doc).toContain("## Refreshing this matrix");
    expect(doc).toContain("## Run Provenance & Run IDs");
    expect(doc).toContain("ANTHROPIC_API_KEY not set");
  }, 15000);
});

describe("reliability-matrix CLI argument parsing", () => {
  it("should parse valid CLI flags", async () => {
    const parsed = await Effect.runPromise(
      parseMatrixArgs([
        "--models",
        "qwen3:4b,cogito:8b",
        "--features",
        "single-tool-call,abstention",
        "--runs",
        "3",
        "--out",
        "receipt.json",
        "--docs-out",
        "matrix.md",
        "--timeout-ms",
        "45000",
        "--dry-run",
      ]),
    );
    expect(parsed.models).toEqual(["qwen3:4b", "cogito:8b"]);
    expect(parsed.features).toEqual(["single-tool-call", "abstention"]);
    expect(parsed.runs).toBe(3);
    expect(parsed.out).toBe("receipt.json");
    expect(parsed.docsOut).toBe("matrix.md");
    expect(parsed.timeoutMs).toBe(45000);
    expect(parsed.dryRun).toBe(true);
  }, 15000);

  it("should fail with ReliabilityMatrixError on invalid --runs or unknown feature", async () => {
    const badRuns = await Effect.runPromise(Effect.flip(parseMatrixArgs(["--runs", "0"])));
    expect(badRuns._tag).toBe("ReliabilityMatrixError");

    const badFeature = await Effect.runPromise(
      Effect.flip(parseMatrixArgs(["--features", "nonexistent-feature"])),
    );
    expect(badFeature._tag).toBe("ReliabilityMatrixError");
  }, 15000);
});

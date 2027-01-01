import { describe, it, expect } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attributeFailure,
  clusterTraceLintResults,
  lintTraceEvents,
  lintTraceFile,
  loadTrace,
  type TraceEvent,
} from "../src/index.js";

// Regression over trimmed real H3 traces (2026-11-03 corpus, qwen3:4b and
// cogito:8b on ollama). Trimmed to the event kinds attribution reads, with the
// repo path rewritten to /repo. Each label below was hand-checked against the
// full trace (seq numbers are the original ones).

const fixture = (name: string): string => join(import.meta.dir, "fixtures", name);

describe("attributeFailure — real H3 traces", () => {
  it("cogito h3-required-tools run0: the CSV was in the request and the written mean is wrong (model)", async () => {
    const a = attributeFailure(await loadTrace(fixture("h3-cogito-required-tools-run0.jsonl")));
    expect(a.verdict).toBe("model");
    expect(a.reason).toBe("model:had-evidence-wrong-output");
    expect(a.confidence).toBe("decisive");
    // Turn seq 1226 wrote mean.txt=20.48; file-read#1215 (the CSV) is in its request.
    expect(a.divergenceTurn).toEqual({ iter: 3, seq: 1226 });
    expect(a.target?.ref).toBe("mean.txt");
    expect(a.evidence.some((e) => e.seq === 1215)).toBe(true);
  });

  it("cogito h3-exact-value run1: the printed call was parsed into an object-literal path, then the run abstained (harness)", async () => {
    const a = attributeFailure(await loadTrace(fixture("h3-cogito-exact-value-run1.jsonl")));
    expect(a.verdict).toBe("harness");
    expect(a.reason).toBe("harness:tool-call-corrupted");
    expect(a.confidence).toBe("decisive");
    expect(a.evidence.some((e) => e.seq === 3122 && e.detail.includes("object-literal"))).toBe(true);
  });

  it("qwen rw-2 run0: the native file-write for analysis.md was dropped by a strategy switch (harness)", async () => {
    const a = attributeFailure(await loadTrace(fixture("h3-qwen-rw-2-run0.jsonl")));
    expect(a.verdict).toBe("harness");
    expect(a.reason).toBe("harness:tool-call-dropped");
    expect(a.divergenceTurn).toEqual({ iter: 3, seq: 87 });
    expect(a.target?.ref).toBe("analysis.md");
    expect(a.evidence.some((e) => e.eventKind === "strategy-switched" && e.seq === 95)).toBe(true);
  });

  it("is deterministic: the same trace yields the same attribution", async () => {
    const t = await loadTrace(fixture("h3-qwen-rw-2-run0.jsonl"));
    expect(attributeFailure(t)).toEqual(attributeFailure(t));
  });
});

// ─── Wave 8a: Zero-token Trace Invariant Linter (Tier A fixtures) ─────────────

const base = (runId: string, seq: number, iter = 1) => ({
  runId,
  timestamp: 1_700_000_000_000 + seq * 100,
  iter,
  seq,
  depth: 0,
});

const runStarted = (
  runId: string,
  model = "qwen3:8b",
  config: Record<string, unknown> = {},
): TraceEvent => ({
  ...base(runId, 1, -1),
  kind: "run-started",
  task: "inspect repo",
  model,
  provider: "ollama",
  config,
});

const contract = (runId: string, horizon: string, seq = 2): TraceEvent => ({
  ...base(runId, seq, 0),
  kind: "contract-compiled",
  requirements: [],
  deliverables: [],
  horizon,
});

const mainExchange = (
  runId: string,
  seq: number,
  iter: number,
  overrides: Partial<Extract<TraceEvent, { kind: "llm-exchange" }>> = {},
): TraceEvent => ({
  ...base(runId, seq, iter),
  kind: "llm-exchange",
  provider: "ollama",
  model: "qwen3:8b",
  requestKind: "complete",
  purpose: "think",
  systemPrompt: "You are a helpful agent.",
  systemPromptChars: 500,
  promptPrefixHash: "sha256:stable-prefix",
  messages: [{ role: "user", content: "hello" }],
  toolSchemaNames: ["file-read", "shell-execute"],
  response: { content: "ok", tokensIn: 1000, tokensOut: 120, durationMs: 400 },
  ...overrides,
});

describe("trace invariant linter (Wave 8a)", () => {
  it("rule 1 (turn0-surface-bloat): flags >11 tools on short-horizon default auto surface (01MB6J3ETA)", () => {
    const runId = "01MB6J3ETA";
    const fourteenTools = Array.from({ length: 14 }, (_, i) => `tool-${i + 1}`);
    const report = lintTraceEvents([
      runStarted(runId, "qwen3:8b"),
      contract(runId, "short"),
      mainExchange(runId, 3, 1, { toolSchemaNames: fourteenTools }),
    ]);
    expect(report.clean).toBe(false);
    expect(report.errorCount).toBe(1);
    expect(report.violations[0]?.ruleId).toBe("turn0-surface-bloat");
    expect(report.violations[0]?.severity).toBe("error");
    expect(report.violations[0]?.runId).toBe(runId);
  });

  it("rule 2 (prefix-hash-drift): flags drifting promptPrefixHash and missing systemPromptChars (01MB6J972F)", () => {
    const runId = "01MB6J972F";
    const report = lintTraceEvents([
      runStarted(runId, "cogito:8b"),
      mainExchange(runId, 2, 1, { model: "cogito:8b", promptPrefixHash: "hash-a", systemPromptChars: 500 }),
      mainExchange(runId, 3, 2, { model: "cogito:8b", promptPrefixHash: "hash-b", systemPromptChars: 0 }),
    ]);
    const hits = report.violations.filter((v) => v.ruleId === "prefix-hash-drift");
    expect(hits).toHaveLength(2);
    expect(hits.every((v) => v.severity === "error")).toBe(true);
    expect(hits.some((v) => v.detail.includes("drifted"))).toBe(true);
    expect(hits.some((v) => v.detail.includes("systemPromptChars"))).toBe(true);
  });

  it("rule 2 (prefix-hash-drift): scopes per runId so parent + child subagent with different hashes produce 0 violations while single-runId drift still errors", () => {
    const parentId = "parent-run-01";
    const childId = "child-run-01";
    const multiRun = lintTraceEvents([
      runStarted(parentId, "qwen3:8b"),
      mainExchange(parentId, 2, 1, { promptPrefixHash: "hash-parent", systemPromptChars: 600 }),
      { ...runStarted(childId, "qwen3:8b"), seq: 3, depth: 1, rootRunId: parentId },
      mainExchange(childId, 4, 1, { depth: 0, rootRunId: parentId, promptPrefixHash: "hash-child", systemPromptChars: 420 }),
      mainExchange(childId, 5, 2, { depth: 1, rootRunId: parentId, promptPrefixHash: "hash-child", systemPromptChars: 420 }),
      mainExchange(parentId, 6, 2, { promptPrefixHash: "hash-parent", systemPromptChars: 600 }),
    ]);
    expect(multiRun.violations.filter((v) => v.ruleId === "prefix-hash-drift")).toHaveLength(0);
    expect(multiRun.clean).toBe(true);

    const singleRunDrift = lintTraceEvents([
      runStarted(parentId, "qwen3:8b"),
      mainExchange(parentId, 2, 1, { promptPrefixHash: "hash-parent-a", systemPromptChars: 600 }),
      mainExchange(parentId, 3, 2, { promptPrefixHash: "hash-parent-b", systemPromptChars: 600 }),
    ]);
    const driftHits = singleRunDrift.violations.filter((v) => v.ruleId === "prefix-hash-drift");
    expect(driftHits).toHaveLength(1);
    expect(driftHits[0]?.severity).toBe("error");
    expect(driftHits[0]?.runId).toBe(parentId);
    expect(driftHits[0]?.detail).toContain("drifted");
  });

  it("rule 3 (utility-thinking-runaway): flags utility exchange with thinkingChars>0, tokensOut>1500, or durationMs>15000 (01MB6JC35V)", () => {
    const runId = "01MB6JC35V";
    const report = lintTraceEvents([
      runStarted(runId, "qwen3:8b"),
      mainExchange(runId, 2, 1),
      mainExchange(runId, 3, 1, {
        purpose: "classify",
        maxTokens: 200,
        response: { content: "short", thinkingChars: 940, tokensOut: 1800, durationMs: 22_000 },
      }),
    ]);
    const hits = report.violations.filter((v) => v.ruleId === "utility-thinking-runaway");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.severity).toBe("error");
    expect(hits[0]?.detail).toContain("thinkingChars=940");
  });

  it("rule 4 (silent-tool-extraction-stall): flags extract exchange firing while tool call is in flight (01MB6JCP4J)", () => {
    const runId = "01MB6JCP4J";
    const report = lintTraceEvents([
      runStarted(runId, "qwen3:8b", {}),
      { ...base(runId, 2, 1), kind: "tool-call-start", toolName: "shell-execute", args: { command: "ls" } },
      mainExchange(runId, 3, 1, {
        purpose: "extract",
        response: { content: "summary", tokensOut: 80, durationMs: 300 },
      }),
      { ...base(runId, 4, 1), kind: "tool-call-end", toolName: "shell-execute", ok: true, result: "a.ts\nb.ts" },
    ]);
    const hits = report.violations.filter((v) => v.ruleId === "silent-tool-extraction-stall");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.severity).toBe("error");
  });

  it("rule 5 (shell-error-marked-ok): flags timeout, denial, exit>=2, exit 1 + stderr, and ledger-entry (01MB6JT728)", () => {
    const runId = "01MB6JT728";
    const report = lintTraceEvents([
      runStarted(runId, "qwen3:8b"),
      { ...base(runId, 2, 1), kind: "tool-call-end", toolName: "shell-execute", ok: true, result: "Command timed out after 30s [exit code 124]" },
      { ...base(runId, 3, 2), kind: "tool-call-end", toolName: "shell-execute", ok: true, result: "Approval denied by user" },
      { ...base(runId, 4, 3), kind: "tool-call-end", toolName: "shell-execute", ok: true, result: "syntax error [exit code 2]" },
      { ...base(runId, 5, 4), kind: "tool-call-end", toolName: "shell-execute", ok: true, result: "[stderr]\nPermission denied\n[exit code 1]" },
      {
        ...base(runId, 6, 5),
        kind: "ledger-entry",
        entries: [{ seq: 1, kind: "tool-result", tool: "shell-execute", ok: true, result: "[exit code 137]" }],
      },
    ]);
    const hits = report.violations.filter((v) => v.ruleId === "shell-error-marked-ok");
    expect(hits).toHaveLength(5);
    expect(hits.every((v) => v.severity === "error")).toBe(true);
  });

  it("rule 6 (premature-low-pressure-masking): flags compression of modest results at <55% pressure on both projection-rendered and llm-exchange", () => {
    const runId = "run-mask-01";
    const report = lintTraceEvents([
      runStarted(runId, "qwen3:8b"),
      {
        ...base(runId, 2, 1),
        kind: "projection-rendered",
        sections: ["task", "tool-results"],
        refs: [],
        droppedRefs: [],
        chars: 4000,
        window: 32_768,
        compressions: [{ tool: "file-read", rawChars: 2400, shownChars: 400, budget: 400 }],
      },
      mainExchange(runId, 3, 2, {
        contextWindow: { tokens: 32_768, source: "provider" },
        context: {
          sections: [{ section: "task", chars: 800, tokens: 200, tokenSource: "estimate" }],
          changes: [{ change: "compressed", section: "tool-results", tool: "shell-execute", charsBefore: 1800, charsAfter: 300 }],
        },
        response: { content: "ok", tokensIn: 4000, tokensOut: 100 },
      }),
    ]);
    const hits = report.violations.filter((v) => v.ruleId === "premature-low-pressure-masking");
    expect(hits).toHaveLength(2);
    expect(hits.every((v) => v.severity === "error")).toBe(true);
  });

  it("rule 7 (false-success-zero-ok-or-rejected): flags rejected verdict, early-stop with 0 ok tools, and null outcome.verifierVerdict", () => {
    const r1 = lintTraceEvents([
      runStarted("fs-1", "qwen3:8b"),
      {
        ...base("fs-1", 2, 1),
        kind: "verifier-verdict",
        action: "final-answer",
        terminal: true,
        verified: false,
        severity: "reject",
        summary: "missing deliverable",
        checks: [{ name: "deliverable", passed: false, severity: "reject" }],
      },
      { ...base("fs-1", 3, 1), kind: "run-completed", status: "success", totalTokens: 100, totalCostUsd: 0, durationMs: 500 },
    ]);
    expect(r1.violations.some((v) => v.ruleId === "false-success-zero-ok-or-rejected" && v.severity === "error")).toBe(true);

    const r2 = lintTraceEvents([
      runStarted("fs-2", "qwen3:8b"),
      { ...base("fs-2", 2, 1), kind: "tool-call-end", toolName: "file-read", args: { path: "x" }, ok: false, error: "ENOENT" },
      { ...base("fs-2", 3, 1), kind: "run-completed", status: "success", terminatedBy: "dispatcher_early_stop", totalTokens: 100, totalCostUsd: 0, durationMs: 500 },
    ]);
    expect(r2.violations.some((v) => v.ruleId === "false-success-zero-ok-or-rejected" && v.severity === "error")).toBe(true);

    const r3 = lintTraceEvents([
      runStarted("fs-3", "qwen3:8b"),
      { ...base("fs-3", 2, 1), kind: "verifier-verdict", action: "final-answer", terminal: true, verified: true, severity: "pass", summary: "ok", checks: [] },
      {
        ...base("fs-3", 3, 1),
        kind: "run-completed",
        status: "success",
        totalTokens: 100,
        totalCostUsd: 0,
        durationMs: 500,
        outcome: { status: "completed", terminatedBy: null, provenance: "model-final", verdict: null, answerSatisfied: true, success: true, verifierVerdict: null },
      },
    ]);
    expect(r3.violations.some((v) => v.ruleId === "false-success-zero-ok-or-rejected" && v.severity === "error")).toBe(true);
  });

  it("rule 8 (empty-args-repeat): emits warn for 1 failing iteration (even parallel calls) and error for >=2 distinct failing iterations without double-counting start+end", () => {
    const once = lintTraceEvents([
      runStarted("ea-1", "qwen3:8b"),
      { ...base("ea-1", 2, 1), kind: "tool-call-start", toolName: "file-read", args: {} },
      { ...base("ea-1", 3, 1), kind: "tool-call-end", toolName: "file-read", args: {}, ok: false, error: "missing path" },
    ]);
    const onceHits = once.violations.filter((v) => v.ruleId === "empty-args-repeat");
    expect(onceHits).toHaveLength(1);
    expect(onceHits[0]?.severity).toBe("warn");

    // 4x parallel empty {} calls all on iter 0 followed by valid iter 1 -> warn (0 errors)
    const parallelBatch = lintTraceEvents([
      runStarted("ea-parallel", "mimo-v2.6"),
      { ...base("ea-parallel", 2, 0), kind: "tool-call-end", toolName: "shell-execute", args: {}, ok: false, error: "missing command" },
      { ...base("ea-parallel", 3, 0), kind: "tool-call-end", toolName: "shell-execute", args: {}, ok: false, error: "missing command" },
      { ...base("ea-parallel", 4, 0), kind: "tool-call-end", toolName: "shell-execute", args: {}, ok: false, error: "missing command" },
      { ...base("ea-parallel", 5, 0), kind: "tool-call-end", toolName: "shell-execute", args: {}, ok: false, error: "missing command" },
      { ...base("ea-parallel", 6, 1), kind: "tool-call-end", toolName: "shell-execute", args: { command: "echo ok" }, ok: true, result: "ok" },
    ]);
    const parallelHits = parallelBatch.violations.filter((v) => v.ruleId === "empty-args-repeat");
    expect(parallelHits).toHaveLength(1);
    expect(parallelHits[0]?.severity).toBe("warn");
    expect(parallelBatch.errorCount).toBe(0);
    expect(parallelHits[0]?.detail).toContain("4 time(s) across 1 iteration(s)");

    // Empty {} calls across both iter 0 and iter 1 -> error
    const acrossIters = lintTraceEvents([
      runStarted("ea-2", "qwen3:8b"),
      { ...base("ea-2", 2, 0), kind: "tool-call-end", toolName: "shell-execute", args: {}, ok: false, error: "missing command" },
      { ...base("ea-2", 3, 1), kind: "tool-call-end", toolName: "shell-execute", args: {}, ok: false, error: "missing command" },
    ]);
    const acrossHits = acrossIters.violations.filter((v) => v.ruleId === "empty-args-repeat");
    expect(acrossHits).toHaveLength(1);
    expect(acrossHits[0]?.severity).toBe("error");
    expect(acrossIters.errorCount).toBe(1);
    expect(acrossHits[0]?.detail).toContain("2 time(s) across 2 iteration(s)");
  });

  it("rule 9 (short-horizon-todo-thrash): flags >=2 todo calls on short horizon", () => {
    const report = lintTraceEvents([
      runStarted("td-1", "qwen3:8b"),
      contract("td-1", "short"),
      { ...base("td-1", 3, 1), kind: "tool-call-end", toolName: "todo", args: { action: "add", title: "a" }, ok: true },
      { ...base("td-1", 4, 2), kind: "tool-call-end", toolName: "todo", args: { action: "add", title: "b" }, ok: true },
    ]);
    const hits = report.violations.filter((v) => v.ruleId === "short-horizon-todo-thrash");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.severity).toBe("error");
  });

  it("rule 10 (uninspected-spill-verified): emits warn when spilled output is never recalled before verified completion", () => {
    const report = lintTraceEvents([
      runStarted("sp-1", "qwen3:8b"),
      { ...base("sp-1", 2, 1), kind: "tool-call-end", toolName: "shell-execute", args: { command: "cat big.log" }, ok: true, result: "Truncated; stored in _tool_result_1" },
      { ...base("sp-1", 3, 2), kind: "verifier-verdict", action: "final-answer", terminal: true, verified: true, severity: "pass", summary: "ok", checks: [] },
      { ...base("sp-1", 4, 2), kind: "run-completed", status: "success", totalTokens: 500, totalCostUsd: 0, durationMs: 800 },
    ]);
    const hits = report.violations.filter((v) => v.ruleId === "uninspected-spill-verified");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.severity).toBe("warn");
  });

  it("clean post-Wave-7a/7b fixtures produce 0 violations (zero false positives)", () => {
    // 1. Benign grep exit code 1 with empty stderr
    const benignGrep = lintTraceEvents([
      runStarted("clean-grep", "qwen3:8b"),
      contract("clean-grep", "short"),
      mainExchange("clean-grep", 3, 1, { response: { content: "checking", thinkingChars: 1200, tokensIn: 1000, tokensOut: 200 } }),
      { ...base("clean-grep", 4, 1), kind: "tool-call-end", toolName: "shell-execute", args: { command: "grep foo bar.txt" }, ok: true, result: "[exit code 1]" },
      { ...base("clean-grep", 5, 2), kind: "tool-call-end", toolName: "shell-execute", args: { command: "rg baz bar.txt" }, ok: true, result: "[stderr]\n[exit code 1]" },
    ]);
    expect(benignGrep.clean).toBe(true);
    expect(benignGrep.violations).toHaveLength(0);

    // 2. Long-horizon todo with 3 calls
    const longTodo = lintTraceEvents([
      runStarted("clean-todo", "qwen3:8b"),
      contract("clean-todo", "long"),
      { ...base("clean-todo", 3, 1), kind: "tool-call-end", toolName: "todo", args: { action: "add", title: "1" }, ok: true },
      { ...base("clean-todo", 4, 2), kind: "tool-call-end", toolName: "todo", args: { action: "add", title: "2" }, ok: true },
      { ...base("clean-todo", 5, 3), kind: "tool-call-end", toolName: "todo", args: { action: "done", id: "1" }, ok: true },
    ]);
    expect(longTodo.clean).toBe(true);

    // 3. Explicit wide toolset (15 tools on short horizon)
    const fifteen = Array.from({ length: 15 }, (_, i) => `tool-${i + 1}`);
    const explicitWide = lintTraceEvents([
      runStarted("clean-wide", "qwen3:8b", { toolSurfaceMode: "all" }),
      contract("clean-wide", "short"),
      mainExchange("clean-wide", 3, 1, { toolSchemaNames: fifteen }),
    ]);
    expect(explicitWide.clean).toBe(true);

    // 4. Opt-in observationSummary: true with extract call during tool execution
    const optInExtract = lintTraceEvents([
      runStarted("clean-extract", "qwen3:8b", { mechanisms: { observationSummary: true } }),
      { ...base("clean-extract", 2, 1), kind: "tool-call-start", toolName: "shell-execute", args: { command: "ls" } },
      mainExchange("clean-extract", 3, 1, { purpose: "extract", response: { content: "ok", tokensOut: 40, durationMs: 200 } }),
      { ...base("clean-extract", 4, 1), kind: "tool-call-end", toolName: "shell-execute", args: { command: "ls" }, ok: true, result: "ok" },
    ]);
    expect(optInExtract.clean).toBe(true);

    // 5. Inspected spill with recall referencing the spill handle
    const inspectedSpill = lintTraceEvents([
      runStarted("clean-spill", "qwen3:8b"),
      { ...base("clean-spill", 2, 1), kind: "tool-call-end", toolName: "shell-execute", args: { command: "cat log" }, ok: true, result: "stored in _tool_result_1" },
      { ...base("clean-spill", 3, 2), kind: "tool-call-end", toolName: "recall", args: { key: "_tool_result_1" }, ok: true, result: "full text" },
      { ...base("clean-spill", 4, 2), kind: "verifier-verdict", action: "final-answer", terminal: true, verified: true, severity: "pass", summary: "ok", checks: [] },
      { ...base("clean-spill", 5, 2), kind: "run-completed", status: "success", totalTokens: 600, totalCostUsd: 0, durationMs: 900 },
    ]);
    expect(inspectedSpill.clean).toBe(true);
  });

  it("lintTraceFile loads a JSONL file from disk and attaches filePath", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rax-trace-lint-"));
    const file = join(dir, "sample.jsonl");
    try {
      const events: TraceEvent[] = [
        runStarted("file-run-1", "qwen3:8b"),
        contract("file-run-1", "short"),
        mainExchange("file-run-1", 3, 1, { toolSchemaNames: Array.from({ length: 13 }, (_, i) => `t${i}`) }),
      ];
      await writeFile(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
      const report = await lintTraceFile(file);
      expect(report.filePath).toBe(file);
      expect(report.runId).toBe("file-run-1");
      expect(report.errorCount).toBe(1);
      expect(report.violations[0]?.ruleId).toBe("turn0-surface-bloat");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("clusterTraceLintResults ranks multi-model error clusters by impact = affectedRuns * affectedModels * severityWeight", () => {
    const repA = lintTraceEvents([
      runStarted("c-1", "qwen3:8b"),
      contract("c-1", "short"),
      mainExchange("c-1", 3, 1, { toolSchemaNames: Array.from({ length: 14 }, (_, i) => `t${i}`) }),
    ]);
    const repB = lintTraceEvents([
      runStarted("c-2", "qwen3:8b"),
      contract("c-2", "short"),
      mainExchange("c-2", 3, 1, { toolSchemaNames: Array.from({ length: 14 }, (_, i) => `t${i}`) }),
    ]);
    const repC = lintTraceEvents([
      runStarted("c-3", "cogito:8b"),
      contract("c-3", "short"),
      mainExchange("c-3", 3, 1, { model: "cogito:8b", toolSchemaNames: Array.from({ length: 14 }, (_, i) => `t${i}`) }),
    ]);
    const repWarn = lintTraceEvents([
      runStarted("c-4", "qwen3:8b"),
      { ...base("c-4", 2, 1), kind: "tool-call-end", toolName: "file-read", args: {}, ok: false },
    ]);
    const repClean = lintTraceEvents([
      runStarted("c-5", "qwen3:8b"),
      contract("c-5", "short"),
      mainExchange("c-5", 3, 1),
    ]);

    const summary = clusterTraceLintResults([repA, repB, repC, repWarn, repClean]);
    expect(summary.totalRuns).toBe(5);
    expect(summary.cleanRuns).toBe(1);
    expect(summary.errorCount).toBe(3);
    expect(summary.warnCount).toBe(1);

    // turn0-surface-bloat hits 2 models (qwen3:8b: 2 runs -> impact 2*2*3=12; cogito:8b: 1 run -> impact 1*2*3=6)
    // empty-args-repeat hits 1 model (qwen3:8b: 1 run, warn -> impact 1*1*1=1)
    expect(summary.topClusters[0]).toEqual({
      ruleId: "turn0-surface-bloat",
      model: "qwen3:8b",
      severity: "error",
      affectedRuns: 2,
      affectedModels: 2,
      impact: 12,
      sampleRunIds: ["c-1", "c-2"],
    });
    expect(summary.topClusters[1]).toEqual({
      ruleId: "turn0-surface-bloat",
      model: "cogito:8b",
      severity: "error",
      affectedRuns: 1,
      affectedModels: 2,
      impact: 6,
      sampleRunIds: ["c-3"],
    });
    expect(summary.topClusters[2]).toEqual({
      ruleId: "empty-args-repeat",
      model: "qwen3:8b",
      severity: "warn",
      affectedRuns: 1,
      affectedModels: 1,
      impact: 1,
      sampleRunIds: ["c-4"],
    });
  });
});

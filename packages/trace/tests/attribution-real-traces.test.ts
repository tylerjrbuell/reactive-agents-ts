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

  it("rule 3 (utility-thinking-runaway): excludes cold model loadMs via timings.decodeMs or durationMs - loadMs", () => {
    const runId = "run-cold-load-01";
    const cleanWithDecodeMs = lintTraceEvents([
      runStarted(runId, "qwen3:8b"),
      mainExchange(runId, 2, 1),
      mainExchange(runId, 3, 1, {
        purpose: "classify",
        maxTokens: 200,
        response: {
          content: '{"horizon":"short","deliverables":[]}',
          stopReason: "end_turn",
          tokensOut: 48,
          durationMs: 66_500,
          timings: { loadMs: 64_000, prefillMs: 800, decodeMs: 1_500, totalMs: 66_300 },
        },
      }),
    ]);
    expect(cleanWithDecodeMs.violations.filter((v) => v.ruleId === "utility-thinking-runaway")).toHaveLength(0);

    const cleanFallbackSubtracted = lintTraceEvents([
      runStarted(runId, "qwen3:8b"),
      mainExchange(runId, 2, 1),
      mainExchange(runId, 3, 1, {
        purpose: "classify",
        maxTokens: 200,
        response: {
          content: '{"horizon":"short"}',
          stopReason: "end_turn",
          tokensOut: 32,
          durationMs: 65_500,
          timings: { loadMs: 64_000 },
        },
      }),
    ]);
    expect(cleanFallbackSubtracted.violations.filter((v) => v.ruleId === "utility-thinking-runaway")).toHaveLength(0);

    const slowDecodeFlagged = lintTraceEvents([
      runStarted(runId, "qwen3:8b"),
      mainExchange(runId, 2, 1),
      mainExchange(runId, 3, 1, {
        purpose: "classify",
        maxTokens: 200,
        response: {
          content: '{"horizon":"short"}',
          stopReason: "end_turn",
          tokensOut: 120,
          durationMs: 82_000,
          timings: { loadMs: 64_000, decodeMs: 18_000, totalMs: 82_000 },
        },
      }),
    ]);
    const slowHits = slowDecodeFlagged.violations.filter((v) => v.ruleId === "utility-thinking-runaway");
    expect(slowHits).toHaveLength(1);
    expect(slowHits[0]?.severity).toBe("error");
    expect(slowHits[0]?.detail).toContain("decodeMs=18000 > 15000");
  });

  it("rule 3 (utility-thinking-runaway): flags utility stopReason==='max_tokens' prose runaway even below token/duration thresholds", () => {
    const runId = "run-max-tokens-utility-01";
    const report = lintTraceEvents([
      runStarted(runId, "qwen3:8b"),
      mainExchange(runId, 2, 1),
      mainExchange(runId, 3, 1, {
        purpose: "classify",
        maxTokens: 512,
        response: {
          content: "Let me carefully think through every detail of this request before outputting JSON...".repeat(20),
          stopReason: "max_tokens",
          tokensOut: 512,
          durationMs: 4_200,
          timings: { loadMs: 64_000, decodeMs: 4_200, totalMs: 68_200 },
        },
      }),
    ]);
    const hits = report.violations.filter((v) => v.ruleId === "utility-thinking-runaway");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.severity).toBe("error");
    expect(hits[0]?.detail).toContain("stopReason=max_tokens");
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

  it("rule 8 (empty-args-repeat): suppresses 1 recovered {} call, emits warn for 1 unrecovered {} call or >=2 {} calls in 1 iteration, and error for >=2 distinct iterations without double-counting start+end", () => {
    // 1. Single {} call followed by ok: true for the same tool in the same run -> 0 findings
    const recovered = lintTraceEvents([
      runStarted("ea-recovered", "mimo-v2.6:latest"),
      { ...base("ea-recovered", 2, 1), kind: "tool-call-start", toolName: "file-read", args: {} },
      { ...base("ea-recovered", 3, 1), kind: "tool-call-end", toolName: "file-read", args: {}, ok: false, error: "missing path" },
      { ...base("ea-recovered", 4, 2), kind: "tool-call-start", toolName: "file-read", args: { path: "README.md" } },
      { ...base("ea-recovered", 5, 2), kind: "tool-call-end", toolName: "file-read", args: { path: "README.md" }, ok: true, result: "ok" },
    ]);
    expect(recovered.violations.filter((v) => v.ruleId === "empty-args-repeat")).toHaveLength(0);
    expect(recovered.warnCount).toBe(0);
    expect(recovered.errorCount).toBe(0);
    expect(recovered.clean).toBe(true);

    // 2. Single unrecovered {} call -> warn
    const once = lintTraceEvents([
      runStarted("ea-1", "qwen3:8b"),
      { ...base("ea-1", 2, 1), kind: "tool-call-start", toolName: "file-read", args: {} },
      { ...base("ea-1", 3, 1), kind: "tool-call-end", toolName: "file-read", args: {}, ok: false, error: "missing path" },
    ]);
    const onceHits = once.violations.filter((v) => v.ruleId === "empty-args-repeat");
    expect(onceHits).toHaveLength(1);
    expect(onceHits[0]?.severity).toBe("warn");

    // 3. >=2 parallel empty {} calls in 1 iteration (even if recovered later) -> warn (0 errors)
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

    // 4. Empty {} calls across >=2 distinct iterations -> error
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

  it("rule 11 (false-success-uninspected-spill): flags status:'success' when spilled-observation-inspected failed and stays clean on recovery or failure status", () => {
    // 1. Verifier verdict check failed + run-completed success -> error
    const rVerdict = lintTraceEvents([
      runStarted("fs-spill-1", "qwen3:8b"),
      {
        ...base("fs-spill-1", 2, 1),
        kind: "verifier-verdict",
        action: "final-answer",
        terminal: true,
        verified: false,
        severity: "warn",
        summary: "spilled observation was not inspected",
        checks: [{ name: "spilled-observation-inspected", passed: false, severity: "warn" }],
      },
      { ...base("fs-spill-1", 3, 1), kind: "run-completed", status: "success", totalTokens: 400, totalCostUsd: 0, durationMs: 600 },
    ]);
    const h1 = rVerdict.violations.filter((v) => v.ruleId === "false-success-uninspected-spill");
    expect(h1).toHaveLength(1);
    expect(h1[0]?.severity).toBe("error");

    // 2. Outcome failedChecks includes uninspected-spilled-observation + status:'success' -> error
    const rOutcome = lintTraceEvents([
      runStarted("fs-spill-2", "cogito:8b"),
      {
        ...base("fs-spill-2", 2, 1),
        kind: "run-completed",
        status: "success",
        totalTokens: 500,
        totalCostUsd: 0,
        durationMs: 700,
        outcome: {
          status: "completed",
          terminatedBy: null,
          provenance: "model-final",
          verdict: null,
          answerSatisfied: true,
          success: true,
          verifierVerdict: { verified: false, failedChecks: ["uninspected-spilled-observation"] },
        },
      },
    ]);
    expect(rOutcome.violations.some((v) => v.ruleId === "false-success-uninspected-spill" && v.severity === "error")).toBe(true);

    // 3. Clean: earlier failed check recovered in a later passing verdict
    const rRecovered = lintTraceEvents([
      runStarted("fs-spill-ok", "qwen3:8b"),
      {
        ...base("fs-spill-ok", 2, 1),
        kind: "verifier-verdict",
        action: "final-answer",
        terminal: false,
        verified: false,
        severity: "warn",
        summary: "spilled observation not yet inspected",
        checks: [{ name: "spilled-observation-inspected", passed: false, severity: "warn" }],
      },
      {
        ...base("fs-spill-ok", 3, 2),
        kind: "verifier-verdict",
        action: "final-answer",
        terminal: true,
        verified: true,
        severity: "pass",
        summary: "all checks passed",
        checks: [{ name: "spilled-observation-inspected", passed: true, severity: "pass" }],
      },
      { ...base("fs-spill-ok", 4, 2), kind: "run-completed", status: "success", totalTokens: 600, totalCostUsd: 0, durationMs: 800 },
    ]);
    expect(rRecovered.violations.filter((v) => v.ruleId === "false-success-uninspected-spill")).toHaveLength(0);
    expect(rRecovered.clean).toBe(true);

    // 4. Clean: run-completed status is "failure" (honest failure, not false success)
    const rHonestFail = lintTraceEvents([
      runStarted("fs-spill-fail", "qwen3:8b"),
      {
        ...base("fs-spill-fail", 2, 1),
        kind: "verifier-verdict",
        action: "final-answer",
        terminal: true,
        verified: false,
        severity: "reject",
        summary: "uninspected spill",
        checks: [{ name: "spilled-observation-inspected", passed: false, severity: "reject" }],
      },
      { ...base("fs-spill-fail", 3, 1), kind: "run-completed", status: "failure", totalTokens: 400, totalCostUsd: 0, durationMs: 600 },
    ]);
    expect(rHonestFail.violations.filter((v) => v.ruleId === "false-success-uninspected-spill")).toHaveLength(0);
  });

  it("rule 12 (false-success-masked-or-explicit-failure): flags status:'success' with [Masked]/[Details masked]/explicit fetch-failure text and stays clean on real reports", () => {
    const rMasked = lintTraceEvents([
      runStarted("fs-mask-1", "qwen3:8b"),
      {
        ...base("fs-mask-1", 2, 1),
        kind: "run-completed",
        status: "success",
        output: "Summary of commits: 1. [Details masked] 2. [Masked]",
        totalTokens: 300,
        totalCostUsd: 0,
        durationMs: 400,
      },
    ]);
    expect(rMasked.violations.filter((v) => v.ruleId === "false-success-masked-or-explicit-failure")).toHaveLength(1);
    expect(rMasked.violations[0]?.severity).toBe("error");

    // Falls back to last main llm-exchange response.content when run-completed.output is absent
    const rExplicit = lintTraceEvents([
      runStarted("fs-mask-2", "cogito:8b"),
      mainExchange("fs-mask-2", 2, 1, {
        response: { content: "The attempt to fetch the commits failed and data not yet retrieved.", tokensIn: 800, tokensOut: 40 },
      }),
      { ...base("fs-mask-2", 3, 1), kind: "run-completed", status: "success", totalTokens: 840, totalCostUsd: 0, durationMs: 500 },
    ]);
    expect(rExplicit.violations.some((v) => v.ruleId === "false-success-masked-or-explicit-failure" && v.severity === "error")).toBe(true);

    // Clean: normal report mentioning "11 failed" deployments or honest policy refusal
    const rClean = lintTraceEvents([
      runStarted("fs-mask-clean", "qwen3:8b"),
      {
        ...base("fs-mask-clean", 2, 1),
        kind: "run-completed",
        status: "success",
        output: "Deployments: 23 succeeded, 11 failed, 6 rolled_back. Failed duration sum: 55967 ms (mean 5087.91 ms).",
        totalTokens: 900,
        totalCostUsd: 0,
        durationMs: 600,
      },
    ]);
    expect(rClean.clean).toBe(true);
  });

  it("rule 13 (pre-synthesis-context-wipe): flags >50% promptTokens drop before final answer without compaction (19905->1214) and stays clean when compaction is recorded", () => {
    const rWipe = lintTraceEvents([
      runStarted("wipe-1", "qwen3:14b"),
      mainExchange("wipe-1", 2, 1, {
        model: "qwen3:14b",
        response: {
          content: "",
          toolCalls: [{ name: "shell-execute", arguments: { command: "curl -s http://127.0.0.1/commits" } }],
          tokensIn: 19_905,
          tokensOut: 60,
        },
      }),
      mainExchange("wipe-1", 3, 2, {
        model: "qwen3:14b",
        response: { content: "Here is my final answer.", tokensIn: 1_214, tokensOut: 120 },
      }),
    ]);
    const wipeHits = rWipe.violations.filter((v) => v.ruleId === "pre-synthesis-context-wipe");
    expect(wipeHits).toHaveLength(1);
    expect(wipeHits[0]?.severity).toBe("error");
    expect(wipeHits[0]?.detail).toContain("19905->1214");

    // Clean: compaction event recorded between prev and final exchange
    const rCompacted = lintTraceEvents([
      runStarted("wipe-compacted", "qwen3:14b"),
      mainExchange("wipe-compacted", 2, 1, {
        model: "qwen3:14b",
        response: {
          content: "",
          toolCalls: [{ name: "shell-execute", arguments: { command: "curl -s http://127.0.0.1/commits" } }],
          tokensIn: 19_905,
          tokensOut: 60,
        },
      }),
      {
        ...base("wipe-compacted", 3, 1),
        kind: "state-patch-applied",
        patchKind: "context-compact",
        diff: { removedTokens: 16_000 },
      },
      mainExchange("wipe-compacted", 4, 2, {
        model: "qwen3:14b",
        response: { content: "Here is my compacted final answer.", tokensIn: 3_200, tokensOut: 120 },
      }),
    ]);
    expect(rCompacted.violations.filter((v) => v.ruleId === "pre-synthesis-context-wipe")).toHaveLength(0);
    expect(rCompacted.clean).toBe(true);

    // Clean: <=50% drop (2000 -> 1100)
    const rModest = lintTraceEvents([
      runStarted("wipe-modest", "qwen3:14b"),
      mainExchange("wipe-modest", 2, 1, { response: { content: "", toolCalls: [{ name: "file-read" }], tokensIn: 2_000, tokensOut: 40 } }),
      mainExchange("wipe-modest", 3, 2, { response: { content: "Final answer.", tokensIn: 1_100, tokensOut: 80 } }),
    ]);
    expect(rModest.clean).toBe(true);
  });

  it("rule 14 (runaway-max-tokens-escalation): flags >=3x maxTokens jump after 0-tool max_tokens stop (2000->8000) and stays clean on modest bumps or tool-bearing stops", () => {
    const rRunaway = lintTraceEvents([
      runStarted("esc-1", "qwen3:8b"),
      mainExchange("esc-1", 2, 1, {
        maxTokens: 2_000,
        response: { content: "thinking...", stopReason: "max_tokens", tokensIn: 1_000, tokensOut: 2_000 },
      }),
      mainExchange("esc-1", 3, 2, {
        maxTokens: 8_000,
        response: { content: "done", stopReason: "end_turn", tokensIn: 1_200, tokensOut: 400 },
      }),
    ]);
    const escHits = rRunaway.violations.filter((v) => v.ruleId === "runaway-max-tokens-escalation");
    expect(escHits).toHaveLength(1);
    expect(escHits[0]?.severity).toBe("error");
    expect(escHits[0]?.detail).toContain("2000->8000");

    // Clean: <3x bump (2000 -> 4000)
    const rModest = lintTraceEvents([
      runStarted("esc-modest", "qwen3:8b"),
      mainExchange("esc-modest", 2, 1, {
        maxTokens: 2_000,
        response: { content: "cut off", stopReason: "max_tokens", tokensIn: 1_000, tokensOut: 2_000 },
      }),
      mainExchange("esc-modest", 3, 2, {
        maxTokens: 4_000,
        response: { content: "done", stopReason: "end_turn", tokensIn: 1_200, tokensOut: 300 },
      }),
    ]);
    expect(rModest.clean).toBe(true);

    // Clean: prior max_tokens had toolCalls (not 0-tool)
    const rWithTools = lintTraceEvents([
      runStarted("esc-tools", "qwen3:8b"),
      mainExchange("esc-tools", 2, 1, {
        maxTokens: 2_000,
        response: {
          content: "",
          toolCalls: [{ name: "file-read", arguments: { path: "a.txt" } }],
          stopReason: "max_tokens",
          tokensIn: 1_000,
          tokensOut: 1_900,
        },
      }),
      mainExchange("esc-tools", 3, 2, {
        maxTokens: 8_000,
        response: { content: "done", stopReason: "end_turn", tokensIn: 1_400, tokensOut: 200 },
      }),
    ]);
    expect(rWithTools.clean).toBe(true);
  });

  it("rule 15 (history-prefix-churn): flags repeated mid-history mutation (>=3 turns) and re-mutated masked stubs, while staying clean on append-only growth, volatile tail changes, and single coarse masking sweep", () => {
    const u0 = { role: "user" as const, content: "Inspect the repository and summarize findings." };
    const a1 = { role: "assistant" as const, content: "[tool_use:file-read]" };
    const t1Full = { role: "tool" as const, content: "file1 full content ".repeat(10) };
    const a2 = { role: "assistant" as const, content: "[tool_use:file-read]" };
    const t2Full = { role: "tool" as const, content: "file2 full content ".repeat(10) };
    const a3 = { role: "assistant" as const, content: "[tool_use:file-read]" };
    const t3Full = { role: "tool" as const, content: "file3 full content ".repeat(10) };
    const a4 = { role: "assistant" as const, content: "[tool_use:file-read]" };
    const t4Full = { role: "tool" as const, content: "file4 full content ".repeat(10) };

    const t1MaskedLong = {
      role: "tool" as const,
      content: "[observation masked: file-read returned 4200 chars / 95 lines; ref res_1111aaaa — call recall(ref) to retrieve the full unmasked observation payload]",
    };
    const t1MaskedShort = {
      role: "tool" as const,
      content: "[observation masked: file-read returned 4200 chars; ref res_1111aaaa]",
    };
    const t2Masked = {
      role: "tool" as const,
      content: "[observation masked: file-read returned 3800 chars / 80 lines; ref res_2222bbbb]",
    };
    const t3Masked = {
      role: "tool" as const,
      content: "[observation masked: file-read returned 3100 chars / 60 lines; ref res_3333cccc]",
    };

    // Positive 1: repeated mid-history mutation (>=3 consecutive mutation turns)
    const rChurn = lintTraceEvents([
      runStarted("churn-repeat", "qwen3:14b"),
      mainExchange("churn-repeat", 2, 1, {
        messages: [u0, a1, t1Full, a2, t2Full, a3, t3Full],
      }),
      mainExchange("churn-repeat", 3, 2, {
        messages: [u0, a1, t1MaskedShort, a2, t2Full, a3, t3Full, a4, t4Full],
      }),
      mainExchange("churn-repeat", 4, 3, {
        messages: [u0, a1, t1MaskedShort, a2, t2Masked, a3, t3Full, a4, t4Full],
      }),
      mainExchange("churn-repeat", 5, 4, {
        messages: [u0, a1, t1MaskedShort, a2, t2Masked, a3, t3Masked, a4, t4Full],
      }),
    ]);
    const churnHits = rChurn.violations.filter((v) => v.ruleId === "history-prefix-churn");
    expect(churnHits).toHaveLength(1);
    expect(churnHits[0]?.severity).toBe("error");
    expect(churnHits[0]?.detail).toContain("3/3 consecutive turns mutated mid-history prefix");

    // Positive 2: re-mutating an already-masked observation stub (149 -> 69 chars, even in 1 turn)
    const rRemutate = lintTraceEvents([
      runStarted("churn-remutate", "qwen3:14b"),
      mainExchange("churn-remutate", 2, 1, {
        messages: [u0, a1, t1MaskedLong, a2, t2Full],
      }),
      mainExchange("churn-remutate", 3, 2, {
        messages: [u0, a1, t1MaskedShort, a2, t2Full, a3, t3Full],
      }),
    ]);
    const remutateHits = rRemutate.violations.filter((v) => v.ruleId === "history-prefix-churn");
    expect(remutateHits).toHaveLength(1);
    expect(remutateHits[0]?.severity).toBe("error");
    expect(remutateHits[0]?.detail).toContain("re-mutated already-masked");
    expect(remutateHits[0]?.detail).toContain("msg[2]");

    // Negative 1: append-only growth + trailing volatile harness/Goal tail changes every turn
    const rAppendVolatile = lintTraceEvents([
      runStarted("churn-append-ok", "qwen3:14b"),
      mainExchange("churn-append-ok", 2, 1, {
        messages: [u0, { role: "user", content: "Goal: Inspect the repository\n[resources: 1/10 steps]" }],
      }),
      mainExchange("churn-append-ok", 3, 2, {
        messages: [
          u0,
          a1,
          t1Full,
          { role: "user", content: "[Harness status; not the user]\nGoal: Inspect the repository\n[resources: 2/10 steps]" },
        ],
      }),
      mainExchange("churn-append-ok", 4, 3, {
        messages: [
          u0,
          a1,
          t1Full,
          a2,
          t2Full,
          { role: "user", content: "Outstanding requirements:\n- [answer] answer the user" },
          { role: "user", content: "Guidance:\n- Synthesize your findings now." },
        ],
      }),
      mainExchange("churn-append-ok", 5, 4, {
        messages: [
          u0,
          a1,
          t1Full,
          a2,
          t2Full,
          a3,
          t3Full,
          { role: "user", content: "[Harness status; not the user]\n[resources: 4/10 steps]" },
        ],
      }),
    ]);
    expect(rAppendVolatile.violations.filter((v) => v.ruleId === "history-prefix-churn")).toHaveLength(0);
    expect(rAppendVolatile.clean).toBe(true);

    // Negative 2: single coarse masking sweep followed by byte-identical append-only turns
    const rCoarseSweep = lintTraceEvents([
      runStarted("churn-coarse-ok", "qwen3:14b"),
      mainExchange("churn-coarse-ok", 2, 1, {
        messages: [u0, a1, t1Full, a2, t2Full],
      }),
      mainExchange("churn-coarse-ok", 3, 2, {
        // One coarse sweep masks t1 and t2 together
        messages: [u0, a1, t1MaskedShort, a2, t2Masked, a3, t3Full],
      }),
      mainExchange("churn-coarse-ok", 4, 3, {
        // Subsequent turns keep masked stubs byte-identical and only append
        messages: [
          u0,
          a1,
          t1MaskedShort,
          a2,
          t2Masked,
          a3,
          t3Full,
          a4,
          t4Full,
          { role: "user", content: "[Harness status; not the user]\n[resources: 3/10 steps]" },
        ],
      }),
    ]);
    expect(rCoarseSweep.violations.filter((v) => v.ruleId === "history-prefix-churn")).toHaveLength(0);
    expect(rCoarseSweep.clean).toBe(true);
  });
});

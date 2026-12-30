/**
 * run-ledger-projection.test.ts — RED->GREEN parity tests for Path C One Log (G8) Step 2b.
 *
 * Pins `projectRunLedgerFromEntries(entries, runId)` as a pure computed view over
 * durable `SessionEntry[]` chains:
 * - 0 mismatches vs an identically driven mutable `RunLedger` (incl. `toolCallId` parity)
 * - identical `assess()` output on contracts with ToolCalled, ArtifactProduced, and answer
 * - PR #723 `refused`, `failureKind`, `notExecuted`, and `ok` truthfulness
 * - child sub-agent answer exclusion (foreign `runId` and `sub-agent:*` pass)
 * - `branch_head` rewind chain resolution (abandoned branches excluded)
 */
import { describe, expect, it } from "bun:test";
import type {
  BranchHeadSessionEntry,
  ReadMarkerSessionEntry,
  SessionEntry,
  ToolCallSessionEntry,
  ToolResultSessionEntry,
  TurnSessionEntry,
} from "@reactive-agents/core";
import {
  appendEntries,
  assess,
  compileRunContract,
  projectRunLedgerFromEntries,
  type BudgetState,
  type RunLedger,
} from "../../src/index.js";
import { executedToolResults } from "../../src/kernel/ledger/run-ledger.js";
import { isPolicyRefusedToolCall, isPolicyRefusedWrite } from "../../src/kernel/capabilities/verify/policy-refused.js";

const SESSION_ID = "sess-onelog-2b";

function userTurn(
  entryId: string,
  parentEntryId: string | null,
  runId: string,
  content: string,
  timestamp: number,
): TurnSessionEntry {
  return {
    entryId,
    parentEntryId,
    sessionId: SESSION_ID,
    runId,
    timestamp,
    kind: "turn",
    role: "user",
    content,
  };
}

function assistantTurn(
  entryId: string,
  parentEntryId: string | null,
  runId: string,
  content: string,
  timestamp: number,
  extra?: Partial<Pick<TurnSessionEntry, "failed" | "error" | "traceMeta" | "context">>,
): TurnSessionEntry {
  return {
    entryId,
    parentEntryId,
    sessionId: SESSION_ID,
    runId,
    timestamp,
    kind: "turn",
    role: "assistant",
    content,
    ...extra,
  };
}

function toolCall(
  entryId: string,
  parentEntryId: string | null,
  runId: string,
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  timestamp: number,
): ToolCallSessionEntry {
  return {
    entryId,
    parentEntryId,
    sessionId: SESSION_ID,
    runId,
    timestamp,
    kind: "tool_call",
    toolCallId,
    toolName,
    arguments: args,
  };
}

function toolResult(
  entryId: string,
  parentEntryId: string | null,
  runId: string,
  toolCallId: string,
  toolName: string,
  content: ToolResultSessionEntry["content"],
  timestamp: number,
  extra?: Partial<Pick<ToolResultSessionEntry, "isError" | "storedKey" | "spilloverPath" | "rawChars">>,
): ToolResultSessionEntry {
  return {
    entryId,
    parentEntryId,
    sessionId: SESSION_ID,
    runId,
    timestamp,
    kind: "tool_result",
    toolCallId,
    toolName,
    content,
    ...extra,
  };
}

function branchHead(
  entryId: string,
  parentEntryId: string | null,
  timestamp: number,
): BranchHeadSessionEntry {
  return {
    entryId,
    parentEntryId,
    sessionId: SESSION_ID,
    timestamp,
    kind: "branch_head",
  };
}

function readMarker(
  entryId: string,
  parentEntryId: string | null,
  lastReadSeq: number,
  timestamp: number,
): ReadMarkerSessionEntry {
  return {
    entryId,
    parentEntryId,
    sessionId: SESSION_ID,
    timestamp,
    kind: "read_marker",
    lastReadSeq,
  };
}

function makeBudget(iteration: number): BudgetState {
  return {
    iteration,
    maxIterations: 10,
    tokensUsed: 1200,
    costUsd: 0.01,
  };
}

describe("projectRunLedgerFromEntries — One Log Step 2b parity", () => {
  it("matches mutable RunLedger with 0 mismatches and identical assess() across multi-round tool calls, artifacts, and answer", () => {
    const runId = "run-parent-1";
    const entries: SessionEntry[] = [
      // Prior run in same session — must be ignored when projecting run-parent-1
      userTurn("e0", null, "run-prev", "Earlier question", 100),
      assistantTurn("e1", "e0", "run-prev", "Earlier answer", 110),
      // Active run: round 0 (web-search), round 1 (file-write), final assistant turn
      userTurn("e2", "e1", runId, "Search metrics and write report.md", 200),
      toolCall("e3", "e2", runId, "tc_search_1", "web-search", { query: "q4 revenue" }, 201),
      toolResult("e4", "e3", runId, "tc_search_1", "web-search", "Q4 revenue was $42M", 202, {
        storedKey: "_tool_result_1",
      }),
      toolCall(
        "e5",
        "e4",
        runId,
        "tc_write_2",
        "file-write",
        { path: "report.md", content: "# Q4 Report\nRevenue: $42M\n" },
        203,
      ),
      toolResult("e6", "e5", runId, "tc_write_2", "file-write", "✓ Written to report.md", 204),
      assistantTurn("e7", "e6", runId, "I searched Q4 metrics and wrote report.md.", 205),
      readMarker("e8", "e7", 8, 206),
    ];

    const projected = projectRunLedgerFromEntries(entries, runId);

    // Identically driven mutable RunLedger
    const mutable: RunLedger = appendEntries(undefined, [
      {
        kind: "tool-invocation",
        iteration: 0,
        toolName: "web-search",
        args: { query: "q4 revenue" },
        toolCallId: "tc_search_1",
      },
      {
        kind: "tool-result",
        iteration: 0,
        toolName: "web-search",
        toolCallId: "tc_search_1",
        success: true,
        preview: "Q4 revenue was $42M",
        storedKey: "_tool_result_1",
      },
      {
        kind: "tool-invocation",
        iteration: 1,
        toolName: "file-write",
        args: { path: "report.md", content: "# Q4 Report\nRevenue: $42M\n" },
        toolCallId: "tc_write_2",
      },
      {
        kind: "tool-result",
        iteration: 1,
        toolName: "file-write",
        toolCallId: "tc_write_2",
        success: true,
        preview: "✓ Written to report.md",
      },
      {
        kind: "artifact",
        iteration: 1,
        path: "report.md",
        op: "write",
        digest: (projected[4] && projected[4].kind === "artifact" ? projected[4].digest : undefined),
        toolCallId: "tc_write_2",
      },
      {
        kind: "requirement",
        iteration: 1,
        requirementId: "answer",
        status: "satisfied",
      },
    ]);

    // 0 mismatches vs mutable RunLedger (exact deep equality incl. seq & toolCallId)
    expect(projected).toEqual(mutable);

    // Artifact carries deterministic non-empty digest & matching toolCallId
    expect(projected[4]?.kind).toBe("artifact");
    if (projected[4]?.kind === "artifact") {
      expect(projected[4].toolCallId).toBe("tc_write_2");
      expect(projected[4].digest).toMatch(/^[0-9a-f]{8}$/);
    }

    // Identical assess() output
    const contract = compileRunContract("Search metrics and write report.md", {
      requiredTools: ["web-search", "file-write"],
    });
    const budget = makeBudget(1);
    expect(assess(contract, projected, budget)).toEqual(assess(contract, mutable, budget));

    const assessment = assess(contract, projected, budget);
    expect(assessment.requirements.satisfied).toContain("tool:web-search");
    expect(assessment.requirements.satisfied).toContain("tool:file-write");
    expect(assessment.requirements.satisfied).toContain("answer");
    expect(assessment.deliverables.produced.some((d) => d.path === "report.md")).toBe(true);
    expect(assessment.evidenceDelta).toBe(1);
    expect(assessment.previousEvidenceDelta).toBe(1);
  });

  it("preserves PR #723 refused, failureKind, notExecuted, and ok truthfulness without fabricating success or artifacts", () => {
    const runId = "run-truth-1";
    const entries: SessionEntry[] = [
      userTurn("u1", null, runId, "Run code and write /etc/out.txt", 100),
      // 1. Policy-refused write: refused=true, failureKind="refused", success=false, no artifact
      toolCall("c1", "u1", runId, "tc_refused", "file-write", { path: "/etc/out.txt", content: "x" }, 101),
      toolResult(
        "r1",
        "c1",
        runId,
        "tc_refused",
        "file-write",
        "Denied by tool policy: path outside the working root",
        102,
        { isError: true },
      ),
      // 2. Not-executed code-execute payload: executed:false without exitCode
      toolCall("c2", "r1", runId, "tc_not_exec", "code-execute", { language: "ruby", code: "puts 1" }, 103),
      toolResult(
        "r2",
        "c2",
        runId,
        "tc_not_exec",
        "code-execute",
        JSON.stringify({ executed: false, error: "Unsupported language: ruby" }),
        104,
        { isError: true },
      ),
      // 3. Structured ok:false + failureKind:"timed-out" even when isError is omitted
      toolCall("c3", "r2", runId, "tc_timeout", "shell-execute", { command: "sleep 60 > out.log" }, 105),
      toolResult(
        "r3",
        "c3",
        runId,
        "tc_timeout",
        "shell-execute",
        JSON.stringify({ ok: false, failureKind: "timed-out", error: "Command timed out" }),
        106,
      ),
    ];

    const projected = projectRunLedgerFromEntries(entries, runId);
    const mutable: RunLedger = appendEntries(undefined, [
      {
        kind: "tool-invocation",
        iteration: 0,
        toolName: "file-write",
        args: { path: "/etc/out.txt", content: "x" },
        toolCallId: "tc_refused",
      },
      {
        kind: "tool-result",
        iteration: 0,
        toolName: "file-write",
        toolCallId: "tc_refused",
        success: false,
        preview: "Denied by tool policy: path outside the working root",
        refused: true,
        failureKind: "refused",
      },
      {
        kind: "tool-invocation",
        iteration: 1,
        toolName: "code-execute",
        args: { language: "ruby", code: "puts 1" },
        toolCallId: "tc_not_exec",
      },
      {
        kind: "tool-result",
        iteration: 1,
        toolName: "code-execute",
        toolCallId: "tc_not_exec",
        success: false,
        preview: JSON.stringify({ executed: false, error: "Unsupported language: ruby" }),
        harnessAuthored: true,
        failureKind: "not-executed",
      },
      {
        kind: "tool-invocation",
        iteration: 2,
        toolName: "shell-execute",
        args: { command: "sleep 60 > out.log" },
        toolCallId: "tc_timeout",
      },
      {
        kind: "tool-result",
        iteration: 2,
        toolName: "shell-execute",
        toolCallId: "tc_timeout",
        success: false,
        preview: JSON.stringify({ ok: false, failureKind: "timed-out", error: "Command timed out" }),
        failureKind: "timed-out",
      },
    ]);

    expect(projected).toEqual(mutable);

    // No artifacts minted for refused / not-executed / timed-out calls
    expect(projected.filter((e) => e.kind === "artifact")).toEqual([]);

    // Policy-refused write & tool-call queries recognize the refused entry
    expect(isPolicyRefusedWrite("/etc/out.txt", [], projected)).toBe(true);
    expect(isPolicyRefusedToolCall("file-write", [], projected)).toBe(true);

    // notExecuted call is excluded from executedToolResults
    const executed = executedToolResults(projected);
    expect(executed.map((e) => e.toolCallId)).not.toContain("tc_not_exec");

    // assess() parity: refused call is excluded from recentFailures, none of the tools are satisfied
    const contract = compileRunContract("Write /etc/out.txt and run code", {
      requiredTools: ["file-write", "code-execute", "shell-execute"],
    });
    const budget = makeBudget(2);
    expect(assess(contract, projected, budget)).toEqual(assess(contract, mutable, budget));
    const assessment = assess(contract, projected, budget);
    expect(assessment.requirements.satisfied).toEqual([]);
    expect(assessment.health.recentFailures).toBe(2); // not_exec + timeout; refused is excluded
  });

  it("excludes child sub-agent answers (foreign runId and sub-agent:* pass) so parent assess() never leaks child completion", () => {
    const parentRunId = "run-parent-sub";
    const entries: SessionEntry[] = [
      userTurn("p1", null, parentRunId, "Delegate research and summarize", 100),
      toolCall("p2", "p1", parentRunId, "tc_delegate", "spawn-agent", { task: "research" }, 101),
      // Child sub-agent entries with foreign runId ("sub-agent:researcher")
      userTurn("ch1", "p2", "sub-agent:researcher", "research", 102),
      toolCall("ch2", "ch1", "sub-agent:researcher", "tc_child_1", "web-search", { query: "x" }, 103),
      toolResult("ch3", "ch2", "sub-agent:researcher", "tc_child_1", "web-search", "child result", 104),
      assistantTurn("ch4", "ch3", "sub-agent:researcher", "Child final answer", 105),
      // Child assistant turn that happens to carry parent runId but sub-agent:* pass metadata
      assistantTurn("ch5", "ch4", parentRunId, "Sub-agent leaked answer", 106, {
        traceMeta: { pass: "sub-agent:researcher" },
      }),
      // Parent receives delegation result, has NOT yet produced its own final answer
      toolResult("p3", "ch5", parentRunId, "tc_delegate", "spawn-agent", "Researcher returned summary", 107),
    ];

    const projected = projectRunLedgerFromEntries(entries, parentRunId);
    const mutable: RunLedger = appendEntries(undefined, [
      {
        kind: "tool-invocation",
        iteration: 0,
        toolName: "spawn-agent",
        args: { task: "research" },
        toolCallId: "tc_delegate",
      },
      {
        kind: "tool-result",
        iteration: 0,
        toolName: "spawn-agent",
        toolCallId: "tc_delegate",
        success: true,
        preview: "Researcher returned summary",
      },
    ]);

    expect(projected).toEqual(mutable);

    const contract = compileRunContract("Delegate research and summarize", {
      requiredTools: ["spawn-agent"],
    });
    const budget = makeBudget(0);
    expect(assess(contract, projected, budget)).toEqual(assess(contract, mutable, budget));
    const assessment = assess(contract, projected, budget);
    expect(assessment.requirements.satisfied).toContain("tool:spawn-agent");
    expect(assessment.requirements.satisfied).not.toContain("answer");
    expect(assessment.requirements.outstanding).toContain("answer");
  });

  it("respects branch_head rewinds by excluding abandoned branch entries and projecting the surviving chain", () => {
    const runId = "run-rewind-1";
    const entries: SessionEntry[] = [
      userTurn("u1", null, runId, "Write final.md", 100),
      toolCall("c1", "u1", runId, "tc_read", "file-read", { path: "notes.txt" }, 101),
      toolResult("r1", "c1", runId, "tc_read", "file-read", "draft notes", 102),
      // Abandoned branch: wrote wrong.md and answered
      toolCall("c_bad", "r1", runId, "tc_bad_write", "file-write", { path: "wrong.md", content: "bad" }, 103),
      toolResult("r_bad", "c_bad", runId, "tc_bad_write", "file-write", "✓ Written to wrong.md", 104),
      assistantTurn("a_bad", "r_bad", runId, "Wrote wrong.md", 105),
      // Rewind back to r1!
      branchHead("bh1", "r1", 106),
      // Surviving post-rewind continuation: writes final.md and answers
      toolCall("c_good", "r1", runId, "tc_good_write", "file-write", { path: "final.md", content: "good" }, 107),
      toolResult("r_good", "c_good", runId, "tc_good_write", "file-write", "✓ Written to final.md", 108),
      assistantTurn("a_good", "r_good", runId, "Wrote final.md", 109),
    ];

    const projected = projectRunLedgerFromEntries(entries, runId);

    // Abandoned branch tool calls, artifacts, and answers are absent
    const callIds = projected
      .filter((e) => e.kind === "tool-invocation" || e.kind === "tool-result")
      .map((e) => e.toolCallId);
    expect(callIds).toEqual(["tc_read", "tc_read", "tc_good_write", "tc_good_write"]);
    expect(callIds).not.toContain("tc_bad_write");

    const artifactPaths = projected.filter((e) => e.kind === "artifact").map((e) => e.path);
    expect(artifactPaths).toEqual(["final.md"]);

    const contract = compileRunContract("Write final.md", {
      requiredTools: ["file-read", "file-write"],
    });
    const assessment = assess(contract, projected, makeBudget(1));
    expect(assessment.deliverables.produced.map((d) => d.path)).toEqual(["final.md"]);
    expect(assessment.requirements.satisfied).toContain("answer");
  });

  it("returns empty ledger when branch_head rewinds to null (reset) or runId has no entries", () => {
    const runId = "run-reset-1";
    const entries: SessionEntry[] = [
      userTurn("u1", null, runId, "Hello", 100),
      assistantTurn("a1", "u1", runId, "Hi", 101),
      branchHead("bh_reset", null, 102),
    ];
    expect(projectRunLedgerFromEntries(entries, runId)).toEqual([]);
    expect(projectRunLedgerFromEntries(entries, "run-nonexistent")).toEqual([]);
  });

  it("marks empty text-only tool results as empty:true, preserves multimodal results, and ignores failed assistant turns", () => {
    const runId = "run-edge-1";
    const entries: SessionEntry[] = [
      userTurn("u1", null, runId, "Check", 100),
      toolCall("c1", "u1", runId, "tc_empty", "web-search", { query: "nothing" }, 101),
      toolResult("r1", "c1", runId, "tc_empty", "web-search", "   ", 102),
      toolCall("c2", "r1", runId, "tc_img", "screenshot", { url: "https://example.com" }, 103),
      toolResult(
        "r2",
        "c2",
        runId,
        "tc_img",
        "screenshot",
        [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
        104,
      ),
      assistantTurn("a_fail", "r2", runId, "Something went wrong", 105, {
        failed: true,
        error: "Provider timeout",
      }),
    ];

    const projected = projectRunLedgerFromEntries(entries, runId);
    const results = projected.filter((e) => e.kind === "tool-result");
    expect(results).toHaveLength(2);
    expect(results[0]?.empty).toBe(true);
    expect(results[1]?.empty).toBeUndefined();
    expect(projected.filter((e) => e.kind === "requirement")).toEqual([]);
  });
});

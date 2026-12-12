// Run: bun run repo test packages/reasoning/tests/assembly/compaction-approval-deferral.test.ts
//
// Arc 2 boundary hardening (GH #327, Requirement 3):
//   When a run is suspended awaiting human tool approval, defer context
//   compaction until the approval resolves so pending tool-call IDs and
//   rationale are never summarized away mid-gate.
import { describe, it, expect } from "bun:test";
import { compact, type CompactMessage, type ResultInfo } from "../../src/assembly/compaction.js";
import { mintScratchpadRef } from "../../src/assembly/ref-grammar.js";
import { fromKernelState } from "../../src/assembly/from-kernel-state.js";
import { project } from "../../src/assembly/project.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import type { KernelState } from "../../src/kernel/state/kernel-state.js";

function buildOverBudgetThread(): {
  messages: CompactMessage[];
  resultInfo: Map<string, ResultInfo>;
} {
  const messages: CompactMessage[] = [{ role: "user", content: "GOAL: audit and clean stale database rows" }];
  const resultInfo = new Map<string, ResultInfo>();
  for (let i = 0; i < 6; i++) {
    const callId = `call_${i}`;
    messages.push({
      role: "assistant",
      content: `Rationale step ${i}: inspect partition ${i} before cleanup.`,
      toolCalls: [{ id: callId, name: "db-query", arguments: { partition: i } }],
    });
    messages.push({
      role: "tool_result",
      toolCallId: callId,
      toolName: "db-query",
      content: `partition_${i}: `.padEnd(600, "d"),
    });
    resultInfo.set(callId, { ref: mintScratchpadRef(i), preserve: false });
  }
  // Pending gated tool call awaiting approval (no tool_result yet).
  messages.push({
    role: "assistant",
    content: "Rationale: deleting confirmed stale rows in partition 5 after verifying checksums.",
    toolCalls: [{ id: "pending_delete_42", name: "delete-rows", arguments: { partition: 5 } }],
  });
  return { messages, resultInfo };
}

function makeKernelState(awaitingApproval: boolean): KernelState {
  const messages: KernelState["messages"] = [{ role: "user", content: "GOAL: cleanup database" }];
  for (let i = 0; i < 8; i++) {
    const callId = `kcall_${i}`;
    messages.push({
      role: "assistant",
      content: `Step ${i} rationale: gathering evidence from table_${i}`,
      toolCalls: [{ id: callId, name: "db-query", arguments: { table: `table_${i}` } }],
    });
    messages.push({
      role: "tool_result",
      toolCallId: callId,
      toolName: "db-query",
      content: `rows_${i}: `.padEnd(1500, "x"),
    });
  }
  return {
    taskId: "compaction-defer-test",
    strategy: "reactive",
    kernelType: "react",
    steps: [],
    toolsUsed: new Set(["db-query"]),
    scratchpad: new Map<string, string>(),
    iteration: 8,
    tokens: 0,
    cost: 0,
    status: "thinking",
    output: null,
    error: null,
    llmCalls: 8,
    meta: awaitingApproval
      ? {
          awaitingApprovalFor: {
            gateId: "gate-99",
            toolName: "delete-rows",
            args: { partition: 5 },
          },
        }
      : {},
    controllerDecisionLog: [],
    messages,
  };
}

describe("Arc 2 #327 — Compaction deferral during pending approvals", () => {
  it("compact({ pendingApproval: true }) defers compaction even when far over limitChars, preserving all tool-call IDs and rationale", () => {
    const { messages, resultInfo } = buildOverBudgetThread();

    const deferred = compact({
      messages,
      limitChars: 500, // well below thread length (~4000+ chars)
      resultInfo,
      pendingApproval: true,
    });

    expect(deferred.deferred).toBe(true);
    expect(deferred.deferredReason).toBe("pending-approval");
    expect(deferred.attempted).toBe(false);
    expect(deferred.shrank).toBe(false);
    expect(deferred.droppedBlocks).toBe(0);
    expect(deferred.droppedRefs).toEqual([]);
    // Every original message, tool-call ID, and rationale survives verbatim.
    expect(deferred.messages).toEqual(messages);
    const pendingMsg = deferred.messages.at(-1);
    expect(pendingMsg?.content).toContain("deleting confirmed stale rows");
    expect((pendingMsg?.toolCalls as Array<{ id: string }>)[0]?.id).toBe("pending_delete_42");
  }, 15_000);

  it("compaction resumes normally once pendingApproval resolves (false/undefined)", () => {
    const { messages, resultInfo } = buildOverBudgetThread();
    // Simulate approval resolved: tool_result now appended and pendingApproval cleared.
    const resolvedMessages: CompactMessage[] = [
      ...messages,
      {
        role: "tool_result",
        toolCallId: "pending_delete_42",
        toolName: "delete-rows",
        content: "deleted 12 rows",
      },
    ];

    const compacted = compact({
      messages: resolvedMessages,
      limitChars: 1000,
      resultInfo,
      pendingApproval: false,
    });

    expect(compacted.deferred).toBeUndefined();
    expect(compacted.attempted).toBe(true);
    expect(compacted.shrank).toBe(true);
    expect(compacted.droppedBlocks).toBeGreaterThan(0);
  }, 15_000);

  it("defense-in-depth: unanswered assistant tool_use with rationale is never dropped when lastEvidenceIdx === -1", () => {
    const messages: CompactMessage[] = [
      { role: "user", content: "GOAL: deploy release" },
      {
        role: "assistant",
        content: "Rationale: rolling out v0.22.0 after all checks passed. ".padEnd(1200, "r"),
        toolCalls: [{ id: "pending_deploy_1", name: "deploy", arguments: { version: "0.22.0" } }],
      },
    ];

    const result = compact({
      messages,
      limitChars: 300,
      resultInfo: new Map(),
    });

    // Pending assistant tool_use block MUST survive even without prior tool_results!
    expect(result.messages.some((m) => m.role === "assistant" && String(m.content).includes("rolling out v0.22.0"))).toBe(
      true,
    );
    expect(result.droppedBlocks).toBe(0);
  }, 15_000);

  it("fromKernelState + project() defers compaction while state.meta.awaitingApprovalFor is set and compacts once cleared", () => {
    // Tight profile window so the 8-turn thread (~12K chars) overflows messageLimitChars.
    const tightProfile = { ...CONTEXT_PROFILES.local, maxTokens: 1500 };

    const pausedInput = fromKernelState(
      makeKernelState(true),
      tightProfile,
      { system: "You are a careful DB operator." },
      { schemas: [] },
      "cleanup database",
    );
    expect(pausedInput.pendingApproval).toBe(true);

    const pausedProj = project(pausedInput);
    expect(pausedProj.trace.compaction).toBeUndefined();
    expect(
      pausedProj.trace.stages.some(
        (s) => s.name === "compactHistory" && s.note.includes("deferred: pending approval"),
      ),
    ).toBe(true);

    // Once awaitingApprovalFor clears on resume, the same over-budget thread compacts normally.
    const resumedInput = fromKernelState(
      makeKernelState(false),
      tightProfile,
      { system: "You are a careful DB operator." },
      { schemas: [] },
      "cleanup database",
    );
    expect(resumedInput.pendingApproval).toBeUndefined();

    const resumedProj = project(resumedInput);
    expect(resumedProj.trace.compaction).toBeDefined();
    expect(resumedProj.trace.compaction?.droppedBlocks).toBeGreaterThan(0);
  }, 15_000);
});

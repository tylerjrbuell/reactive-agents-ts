import { describe, expect, test } from "bun:test";
import {
  compileRunContract,
  receiptDeliverables,
  receiptToolCallsFromLedger,
} from "@reactive-agents/reasoning";
import { deriveTaskOutcome } from "../src/engine/finalize/derive-outcome.js";
import { makeTaskResult } from "../src/testing/index.js";

const inv = (id: string, name: string, args?: Record<string, unknown>) =>
  ({ kind: "tool-invocation", seq: 0, iteration: 0, toolCallId: id, toolName: name, ...(args ? { args } : {}) });
const res = (id: string, name: string, success: boolean) =>
  ({ kind: "tool-result", seq: 0, iteration: 0, toolCallId: id, toolName: name, success });

describe("receipt tool-call evidence re-bases onto the ledger (kernel single owner)", () => {
  test("ledger pairs derive the run's substantive tool calls with target fingerprints", () => {
    const out = receiptToolCallsFromLedger([
      inv("c1", "file-read", { path: "a.txt" }),
      res("c1", "file-read", true),
      inv("c2", "file-write", { path: "b.txt" }),
      res("c2", "file-write", false),
    ]);
    expect(out).toEqual([
      { name: "file-read", ok: true, target: JSON.stringify([["path", "a.txt"]]) },
      { name: "file-write", ok: false, target: JSON.stringify([["path", "b.txt"]]) },
    ]);
  });

  test("deriveTaskOutcome reads kernel terminalOutcome.toolCalls without scanning reasoningSteps", () => {
    const taskResult = makeTaskResult({
      terminatedBy: "final_answer",
      success: true,
      output: "done",
      metadata: {
        // Steps deliberately contradict the kernel outcome — kernel outcome must win.
        reasoningSteps: [
          { type: "action", metadata: { toolCall: { id: "c9", name: "wrong-tool", arguments: {} } } },
        ] as never,
        extensions: {
          terminalOutcome: {
            status: "completed",
            terminatedBy: "final_answer",
            provenance: "model-final",
            verdict: null,
            answerSatisfied: true,
            success: true,
            toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "a.txt"]]) }],
            interventions: [],
            deliverables: null,
          },
        },
      },
    });
    const out = deriveTaskOutcome(taskResult, { task: "read a.txt", now: 1000 });
    expect(out.toolCalls).toEqual([
      { name: "file-read", ok: true, target: JSON.stringify([["path", "a.txt"]]) },
    ]);
  });

  test("meta tools excluded from ledger path too (final-answer is not evidence)", () => {
    const out = receiptToolCallsFromLedger([inv("c1", "final-answer"), res("c1", "final-answer", true)]);
    expect(out).toEqual([]);
  });
});

describe("a delegated child's merged ledger entries are not the parent's calls", () => {
  const stamp = <T extends object>(e: T) => ({ ...e, pass: "sub-agent:kid" });

  test("a child's failed call (same call id as the parent's) leaks neither a phantom failed call nor an overwritten outcome", () => {
    const out = receiptToolCallsFromLedger([
      inv("call-0-0", "spawn-agent", { task: "x" }),
      res("call-0-0", "spawn-agent", true),
      // child's own first call restarts at call-0-0 and failed
      stamp(inv("call-0-0", "spawn-agent", { task: "y" })),
      stamp(res("call-0-0", "spawn-agent", false)),
      stamp(inv("call-1-0", "file-read", { path: "q" })),
      stamp(res("call-1-0", "file-read", false)),
    ]);
    expect(out).toEqual([{ name: "spawn-agent", ok: true, target: JSON.stringify([["task", "x"]]) }]);
  });
});

describe("deliverable evidence prefers ledger artifact entries (kernel single owner)", () => {
  const contract = compileRunContract("Write the summary to out/report.md");

  test("artifact entry marks a declared deliverable produced without step evidence", () => {
    const out = receiptDeliverables(contract, [], "done", [
      { kind: "artifact", seq: 0, iteration: 0, path: "out/report.md", op: "write", toolCallId: "c1" },
    ]);
    expect(out).not.toBeNull();
    expect(out!.find((d) => d.spec.includes("out/report.md"))?.produced).toBe(true);
  });

  test("missing artifact still reports unproduced", () => {
    const out = receiptDeliverables(contract, [], "done", []);
    expect(out).not.toBeNull();
    expect(out!.find((d) => d.spec.includes("out/report.md"))?.produced).toBe(false);
  });
});

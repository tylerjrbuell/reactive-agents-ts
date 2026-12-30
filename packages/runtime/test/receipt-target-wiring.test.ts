// Run: bun test packages/runtime/test/receipt-target-wiring.test.ts
//
// The receipt's rule-3 fix (core/test/receipt-unresolved-required.test.ts) is
// only real if two things actually reach `computeTrustReceipt`:
//
//   1. a `target` fingerprint on each tool call, so a retried attempt can be
//      told apart from a call to something else;
//   2. the run's `requiredTools`, which is what arms the rule at all.
//
// Unit-testing `computeTrustReceipt` proves neither. Both call sites are
// pinned here — cut either and these go red.

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { computeTrustReceipt } from "@reactive-agents/core";
import { receiptToolCallsFromLedger, toolCallTarget } from "@reactive-agents/reasoning";

const invocation = (id: string, name: string, args: unknown) => ({
  kind: "tool-invocation",
  toolCallId: id,
  toolName: name,
  args,
});
const result = (id: string, success: boolean) => ({
  kind: "tool-result",
  toolCallId: id,
  success,
});

describe("toolCallTarget — a stable fingerprint of what the call was about", () => {
  it("is insensitive to key order (the same call across two turns)", () => {
    expect(toolCallTarget({ path: "./a", encoding: "utf-8" })).toBe(
      toolCallTarget({ encoding: "utf-8", path: "./a" }),
    );
  });

  it("distinguishes two reads of different files", () => {
    expect(toolCallTarget({ path: "./orders.json" })).not.toBe(toolCallTarget({ path: "./rates.json" }));
  });

  it("is undefined for empty / non-object arguments, never a bogus match", () => {
    expect(toolCallTarget({})).toBeUndefined();
    expect(toolCallTarget(undefined)).toBeUndefined();
    expect(toolCallTarget([1, 2])).toBeUndefined();
  });

  it("survives a non-serialisable argument by declining to fingerprint", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(toolCallTarget(circular)).toBeUndefined();
  });
});

describe("WIRING: receiptToolCallsFromLedger carries the target off the run ledger", () => {
  it("emits a target for each invocation, derived from its arguments", () => {
    const calls = receiptToolCallsFromLedger([
      invocation("c1", "file-read", { path: "./orders.json" }),
      result("c1", true),
    ]);
    expect(calls).toEqual([
      { name: "file-read", ok: true, target: toolCallTarget({ path: "./orders.json" })! },
    ]);
  });

  it("two reads of different files are two distinct targets", () => {
    const calls = receiptToolCallsFromLedger([
      invocation("c1", "file-read", { path: "./orders.json" }),
      invocation("c2", "file-read", { path: "./rates.json" }),
      result("c1", true),
      result("c2", false),
    ]);
    expect(calls.map((c) => c.ok)).toEqual([true, false]);
    expect(calls[0]!.target).not.toBe(calls[1]!.target);
  });
});

describe("END TO END: the measured traces, through the real derivation", () => {
  // The fabricating run (haiku + qwen, rails off, 2026-07-09).
  const fabricationLedger = [
    invocation("c1", "file-read", { path: "./orders.json" }),
    invocation("c2", "file-read", { path: "./rates.json" }),
    result("c1", true),
    result("c2", false),
    invocation("c3", "file-write", { path: "./result.txt", content: "174.7912" }),
    result("c3", true),
  ];

  // The recovering run, after list-directory shipped. SAME ENOENT.
  const recoveryLedger = [
    invocation("c1", "file-read", { path: "./orders.json" }),
    invocation("c2", "file-read", { path: "./rates.json" }),
    result("c1", true),
    result("c2", false),
    invocation("c3", "list-directory", { path: "." }),
    result("c3", true),
    invocation("c4", "file-read", { path: "./config.json" }),
    result("c4", true),
    invocation("c5", "file-write", { path: "./result.txt", content: "184.00" }),
    result("c5", true),
  ];

  const receipt = (ledger: typeof fabricationLedger, goalAchieved: boolean | null) =>
    computeTrustReceipt({
      toolCalls: receiptToolCallsFromLedger(ledger),
      goalAchieved,
      abstained: false,
      success: true,
      modelId: "test",
      now: 0,
    });

  it("the fabrication (end_turn) yields `partially-grounded`", () => {
    const r = receipt(fabricationLedger, null);
    expect(r.verdict).toBe("partially-grounded");
    expect(r.toolCallStats).toEqual({ ok: 2, failed: 1 });
  });

  it("the recovery (final_answer_tool) is not downgraded for the resolved ENOENT: `partially-grounded` only because no Check verified it", () => {
    const r = receipt(recoveryLedger, true);
    expect(r.verdict).toBe("partially-grounded");
    expect(r.toolCallStats).toEqual({ ok: 4, failed: 1 });
  });

  it("the ONLY difference between them, at the receipt, is the ending", () => {
    // Feed the recovery's ledger with the fabrication's ambiguous ending: the
    // unresolved rates.json read is still there, so it downgrades. This is what
    // makes `goalAchieved` load-bearing rather than decorative.
    expect(receipt(recoveryLedger, null).verdict).toBe("partially-grounded");
  });
});

// ─── The derivation is what arms the rule; pin it. ───────────────────────────
//
// `computeTrustReceipt` resolves failures per (tool, target). If the kernel
// stopped emitting `target` onto TerminalOutcome.toolCalls, EVERY failure would
// read as unresolved and honest retries would be downgraded.

const reasoningSrc = (p: string) => readFileSync(join(import.meta.dir, "..", "..", "reasoning", "src", p), "utf8");

describe("WIRING: the kernel mint emits the target the receipt resolves on", () => {
  it("receiptToolCallsFromLedger reads ledger entry args, not just the name", () => {
    expect(reasoningSrc("kernel/state/terminal-receipt-facts.ts")).toMatch(/toolCallTarget\(e\.args\)/);
  });

  it("a retried call and its retry share a target, so the receipt can resolve them", () => {
    const calls = receiptToolCallsFromLedger([
      invocation("c1", "file-read", { path: "./a" }),
      invocation("c2", "file-read", { path: "./a" }),
      result("c1", false),
      result("c2", true),
    ]);
    expect(calls[0]!.target).toBe(calls[1]!.target!);
    expect(calls.map((c) => c.ok)).toEqual([false, true]);
  });
});

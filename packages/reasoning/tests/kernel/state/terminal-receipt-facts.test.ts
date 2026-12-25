// Run: bun test packages/reasoning/tests/kernel/state/terminal-receipt-facts.test.ts --timeout 20000
//
// The receipt facts the kernel's terminal record carries (one-terminal-outcome
// spec §3.1): tool calls from the run ledger, deliverables graded against the
// contract the pass ran with. The rules are moved from the runtime's receipt
// derivation (`packages/runtime/src/builder/helpers.ts` deriveFromLedger /
// deriveReceiptDeliverables / toolCallTarget), so the cases and expected values
// below are the runtime suites' own (`receipt-target-wiring.test.ts`,
// `receipt-ledger-rebase.test.ts`, `receipt-meta-tool-exclusion.test.ts`):
// the kernel record must give the same values the runtime gives today.

import { describe, expect, it } from "bun:test";
import {
  outputDeliverableChecks,
  receiptDeliverables,
  receiptToolCallsFromLedger,
  regradeOutputDeliverables,
  toolCallTarget,
} from "../../../src/kernel/state/terminal-receipt-facts.js";
import { compileRunContract } from "../../../src/kernel/contract/run-contract.js";
import type { RunLedger } from "../../../src/kernel/ledger/run-ledger.js";

const inv = (id: string, name: string, args?: Record<string, unknown>) => ({
  kind: "tool-invocation",
  seq: 0,
  iteration: 0,
  toolCallId: id,
  toolName: name,
  ...(args ? { args } : {}),
});
const res = (id: string, name: string, success: boolean) => ({
  kind: "tool-result",
  seq: 0,
  iteration: 0,
  toolCallId: id,
  toolName: name,
  success,
});

describe("toolCallTarget (moved from the runtime receipt helpers)", () => {
  it("is insensitive to key order", () => {
    expect(toolCallTarget({ path: "./a", encoding: "utf-8" })).toBe(
      toolCallTarget({ encoding: "utf-8", path: "./a" }),
    );
  });

  it("distinguishes two reads of different files", () => {
    expect(toolCallTarget({ path: "./orders.json" })).not.toBe(toolCallTarget({ path: "./rates.json" }));
  });

  it("is undefined for empty / non-object arguments", () => {
    expect(toolCallTarget({})).toBeUndefined();
    expect(toolCallTarget(undefined)).toBeUndefined();
    expect(toolCallTarget(null)).toBeUndefined();
    expect(toolCallTarget([1, 2])).toBeUndefined();
  });

  it("drops undefined values before fingerprinting", () => {
    expect(toolCallTarget({ path: "a.txt", encoding: undefined })).toBe(JSON.stringify([["path", "a.txt"]]));
  });

  it("declines to fingerprint a non-serialisable argument", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(toolCallTarget(circular)).toBeUndefined();
  });
});

describe("receiptToolCallsFromLedger (today's runtime deriveFromLedger rule)", () => {
  it("pairs each invocation with its result by call id and fingerprints the target", () => {
    expect(
      receiptToolCallsFromLedger([
        inv("c1", "file-read", { path: "a.txt" }),
        res("c1", "file-read", true),
        inv("c2", "file-write", { path: "b.txt" }),
        res("c2", "file-write", false),
      ]),
    ).toEqual([
      { name: "file-read", ok: true, target: JSON.stringify([["path", "a.txt"]]) },
      { name: "file-write", ok: false, target: JSON.stringify([["path", "b.txt"]]) },
    ]);
  });

  it("an invocation with no matching result (or no call id) is not ok; no args means no target", () => {
    const noId = { kind: "tool-invocation", seq: 1, iteration: 0, toolName: "web-search" };
    expect(receiptToolCallsFromLedger([inv("c1", "file-read"), noId])).toEqual([
      { name: "file-read", ok: false },
      { name: "web-search", ok: false },
    ]);
  });

  it("excludes meta, termination, pseudo and pause tools", () => {
    expect(
      receiptToolCallsFromLedger([
        inv("c1", "final-answer"),
        res("c1", "final-answer", true),
        inv("c2", "abstain"),
        inv("c3", "request_user_input"),
        inv("c4", "completion-guard"),
        inv("c5", "brief"),
        inv("c6", "file-read", { path: "x" }),
        res("c6", "file-read", true),
      ]),
    ).toEqual([{ name: "file-read", ok: true, target: JSON.stringify([["path", "x"]]) }]);
  });

  it("a delegated child's merged entries are not the parent's calls", () => {
    const stamp = <T extends object>(e: T) => ({ ...e, pass: "sub-agent:kid" });
    expect(
      receiptToolCallsFromLedger([
        inv("call-0-0", "spawn-agent", { task: "x" }),
        res("call-0-0", "spawn-agent", true),
        stamp(inv("call-0-0", "spawn-agent", { task: "y" })),
        stamp(res("call-0-0", "spawn-agent", false)),
        stamp(inv("call-1-0", "file-read", { path: "q" })),
        stamp(res("call-1-0", "file-read", false)),
      ]),
    ).toEqual([{ name: "spawn-agent", ok: true, target: JSON.stringify([["task", "x"]]) }]);
  });

  it("other pass stamps (verification retry, continuation) still count, as today", () => {
    const retry = <T extends object>(e: T) => ({ ...e, pass: "verification-retry" });
    expect(receiptToolCallsFromLedger([retry(inv("c1", "web-search")), retry(res("c1", "web-search", true))])).toEqual([
      { name: "web-search", ok: true },
    ]);
  });

  describe("a call whose result was empty", () => {
    const emptyRes = (id: string, name: string) => ({ ...res(id, name, true), empty: true as const });
    const wrote = (id: string) => ({ kind: "artifact", seq: 0, iteration: 0, path: "a.txt", op: "write", toolCallId: id });

    it("is still ok, and carries empty: true", () => {
      expect(
        receiptToolCallsFromLedger([
          inv("c1", "order-lookup"),
          emptyRes("c1", "order-lookup"),
          inv("c2", "file-read"),
          res("c2", "file-read", true),
        ]),
      ).toEqual([
        { name: "order-lookup", ok: true, empty: true },
        { name: "file-read", ok: true },
      ]);
    });

    it("a blank result with an artifact entry of the same call is a proven write, not empty", () => {
      expect(
        receiptToolCallsFromLedger([inv("w1", "file-write"), emptyRes("w1", "file-write"), wrote("w1")]),
      ).toEqual([{ name: "file-write", ok: true }]);
    });

    it("another call's artifact, or a delegated child's with the same id, proves nothing", () => {
      expect(
        receiptToolCallsFromLedger([
          inv("call-0-0", "order-lookup"),
          emptyRes("call-0-0", "order-lookup"),
          wrote("other"),
          { ...wrote("call-0-0"), pass: "sub-agent:kid" },
        ]),
      ).toEqual([{ name: "order-lookup", ok: true, empty: true }]);
    });

    it("a call id reused by another pass is not empty when either result had content", () => {
      const calls = [inv("call-0-0", "order-lookup"), inv("call-0-0", "order-lookup")];
      const full = res("call-0-0", "order-lookup", true);
      const blank = emptyRes("call-0-0", "order-lookup");
      const notEmpty = [
        { name: "order-lookup", ok: true },
        { name: "order-lookup", ok: true },
      ];
      expect(receiptToolCallsFromLedger([...calls, full, blank])).toEqual(notEmpty);
      expect(receiptToolCallsFromLedger([...calls, blank, full])).toEqual(notEmpty);
    });
  });

  it("is empty on an absent or empty ledger", () => {
    expect(receiptToolCallsFromLedger(undefined)).toEqual([]);
    expect(receiptToolCallsFromLedger([])).toEqual([]);
  });
});

describe("receiptDeliverables (computeDeliverableReport over the given contract)", () => {
  const artifact = (path: string, op: "write" | "delete", pass?: "sub-agent:kid"): RunLedger[number] => ({
    kind: "artifact",
    seq: 0,
    iteration: 0,
    path,
    op,
    ...(pass !== undefined ? { pass } : {}),
  });
  const fileContract = compileRunContract("Write the summary to out/report.md");

  it("an artifact entry marks a declared deliverable produced with no step evidence", () => {
    const out = receiptDeliverables(fileContract, [], "done", [artifact("out/report.md", "write")]);
    expect(out?.find((d) => d.spec.includes("out/report.md"))?.produced).toBe(true);
  });

  it("a missing artifact reports unproduced", () => {
    const out = receiptDeliverables(fileContract, [], "done", []);
    expect(out?.find((d) => d.spec.includes("out/report.md"))?.produced).toBe(false);
  });

  it("a delete entry never reads as produced", () => {
    const out = receiptDeliverables(fileContract, [], "done", [artifact("out/report.md", "delete")]);
    expect(out?.find((d) => d.spec.includes("out/report.md"))?.produced).toBe(false);
  });

  it("a delegated child's artifact counts (deliverables read the whole ledger, as today)", () => {
    const out = receiptDeliverables(fileContract, [], "done", [artifact("out/report.md", "write", "sub-agent:kid")]);
    expect(out?.find((d) => d.spec.includes("out/report.md"))?.produced).toBe(true);
  });

  it("null when the contract declares no deliverable", () => {
    expect(receiptDeliverables(compileRunContract("What is the capital of France?"), [], "Paris.", [])).toBeNull();
  });
});

describe("outputDeliverableChecks + regradeOutputDeliverables (post-kernel output changes, T9)", () => {
  const mixedContract = compileRunContract("Write the summary to out/report.md", {
    taskContract: {
      prompt: "Write the summary to out/report.md",
      outputShape: { mustInclude: ["## Summary"] },
    },
  });

  it("identifies only OutputContains rows and re-evaluates them without touching file deliverables", () => {
    const checks = outputDeliverableChecks(mixedContract);
    expect(checks).toHaveLength(1);
    expect(checks[0]!.pattern).toBe("## Summary");

    const initial = receiptDeliverables(mixedContract, [], "## Summary\nAll good.", [
      { kind: "artifact", seq: 0, iteration: 0, path: "out/report.md", op: "write" },
    ])!;
    expect(initial.every((d) => d.produced)).toBe(true);

    // Shipped output withheld (e.g. verification onReject: "block"): answer-section flips false, file stays true.
    const afterBlock = regradeOutputDeliverables(initial, checks, "");
    expect(afterBlock).not.toBe(initial);
    expect(afterBlock.find((d) => d.spec.includes("out/report.md"))?.produced).toBe(true);
    expect(afterBlock.find((d) => d.spec.includes("## Summary"))?.produced).toBe(false);

    // Unchanged output returns original array identity.
    const unchanged = regradeOutputDeliverables(initial, checks, "## Summary\nStill present.");
    expect(unchanged).toBe(initial);
  });

  it("empty checks for file-only contracts", () => {
    expect(outputDeliverableChecks(compileRunContract("Write the summary to out/report.md"))).toEqual([]);
  });
});

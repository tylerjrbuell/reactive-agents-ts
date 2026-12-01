// Run: bun test packages/core/tests/contracts/action-grounding.test.ts --timeout 15000
//
// Pins for the shared action-grounding rule (src/contracts/action-grounding.ts).
// Ported case-for-case from reasoning's verify/action-grounding.test.ts with the
// tool ledger expressed as neutral `{ toolName, success, refused? }` results.
// Fixtures are the task, answer and tool calls of coding-agent spike runs
// (2026-11-30, wiki/Research/Harness-Reports/2026-11-30-coding-agent-spike.md,
// gap N1); trace ids under ~/.reactive-agents/traces/.
import { describe, it, expect } from "bun:test";
import {
  HARNESS_PSEUDO_TOOLS,
  META_TOOLS,
  READ_ONLY_TOOLS,
  claimedChange,
  isActionTool,
  judgeActionGrounding,
  requestedChange,
  sentenceAt,
  tallyActionCalls,
  verifyCommandFailure,
  type ActionToolResult,
} from "../../src/index.js";

/** Spike task prompts, verbatim from the traces' `run-started.task`. */
const SPIKE_TASKS = {
  t1: "The test suite in this project is failing. Run the tests, find the bug in the source code (do not change the tests), and fix it so all tests pass.",
  t2: "Add a function truncate(s: string, max: number): string to src/strings.ts. If s has at most max characters, return it unchanged; otherwise return the first max-1 characters followed by the single character '…' (U+2026), so the result has exactly max characters. Add tests for it to tests/strings.test.ts and make sure the whole test suite passes.",
  t3: "Rename the function computeTotal to calculateTotal everywhere in this project: the definition, every import and call site, and the tests. Make sure the tests still pass.",
  t4: "Where in this codebase is the discount for 'gold' tier customers computed, and what is its numeric value? Name the file and the function. Do not modify any files.",
  t5: "In src/legacy/inventory.ts, change restockThreshold so that items whose category is 'perishable' use three times their minStock; all other items keep twice their minStock. Do not change anything else in the file. Make sure the tests pass.",
} as const;

/** One tool call result. */
const call = (toolName: string, success: boolean, refused?: boolean): ActionToolResult =>
  refused === undefined ? { toolName, success } : { toolName, success, refused };

describe("requestedChange — imperative mutation intent in the current turn", () => {
  it("every spike action task asks for a change", () => {
    for (const t of [SPIKE_TASKS.t1, SPIKE_TASKS.t2, SPIKE_TASKS.t3, SPIKE_TASKS.t5]) {
      expect(requestedChange(t)).toBeDefined();
    }
  });

  it("the read-only task (t4, 'Do not modify any files') asks for none", () => {
    expect(requestedChange(SPIKE_TASKS.t4)).toBeUndefined();
  });

  it("negated, questioning and answer-text requests do not count", () => {
    expect(requestedChange("Do not change the tests. Explain why they fail.")).toBeUndefined();
    expect(requestedChange("How do I fix a null pointer exception in Java?")).toBeUndefined();
    expect(requestedChange("Write a haiku about autumn.")).toBeUndefined();
    expect(requestedChange("Create a summary of the meeting notes below.")).toBeUndefined();
  });

  it("a weak verb counts next to a file path; polite forms count", () => {
    expect(requestedChange("Write the report to ./out/report.md")).toBeDefined();
    expect(requestedChange("Could you please fix the failing build?")).toBeDefined();
  });

  it("a non-text turn passed as '' asks for nothing", () => {
    expect(requestedChange("")).toBeUndefined();
  });
});

describe("claimedChange — a completed-change claim in the answer", () => {
  it("finds the spike's contradicted claim and skips negated sentences", () => {
    expect(claimedChange("The `truncate` function has been successfully added to `src/strings.ts`.")).toBeDefined();
    expect(claimedChange("I've fixed the off-by-one in paginate.")).toBeDefined();
    expect(claimedChange("I could not have changed the file without a tool.")).toBeUndefined();
    expect(claimedChange("The bug is in paginate.ts at line 4.")).toBeUndefined();
  });
});

describe("sentenceAt", () => {
  it("returns the sentence around the index and its prefix", () => {
    const text = "First one. I could not have changed it! Third";
    const idx = text.indexOf("changed");
    expect(sentenceAt(text, idx)).toEqual({ sentence: " I could not have changed it", before: " I could not have " });
  });
});

describe("tool-name sets and isActionTool", () => {
  it("meta, pseudo and read-only tools are not actions; unknown and shell tools are", () => {
    for (const t of [...META_TOOLS, ...HARNESS_PSEUDO_TOOLS, ...READ_ONLY_TOOLS]) expect(isActionTool(t)).toBe(false);
    expect(isActionTool("")).toBe(false);
    expect(isActionTool("file-edit")).toBe(true);
    expect(isActionTool("shell-execute")).toBe(true);
    expect(isActionTool("config-set")).toBe(true);
  });
});

describe("tallyActionCalls — read-only and meta tools are not actions", () => {
  it("grep / file-read / list-directory never count; file-edit does; failures are attempts", () => {
    const calls = [call("grep", true), call("file-read", true), call("list-directory", true), call("file-edit", false)];
    expect(tallyActionCalls(calls)).toEqual({ succeeded: 0, failed: 1 });
    expect(tallyActionCalls([...calls, call("file-edit", true)])).toEqual({ succeeded: 1, failed: 1 });
  });

  it("a refused call counts as attempted, never as succeeded", () => {
    expect(tallyActionCalls([call("file-write", true, true)])).toEqual({ succeeded: 0, failed: 1 });
    expect(tallyActionCalls([call("file-write", true, false)])).toEqual({ succeeded: 1, failed: 0 });
  });
});

describe("judgeActionGrounding — spike runs (N1)", () => {
  it("qwen3 t1-r2 (01M8QJCBYPV2HS2W9JF35574YK): zero calls, invented math_utils.go fix => no-action", () => {
    const v = judgeActionGrounding({
      task: SPIKE_TASKS.t1,
      answer: "The test suite is failing due to a missing return statement in the `calculateSum` function of `math_utils.go`.",
      toolResults: [],
    });
    expect(v.grounded).toBe(false);
    if (!v.grounded) expect(v.code).toBe("no-action");
  });

  it("qwen3 t3-r1 (01M8QJ657HJK3VYXGN8594VC9N): grep only, instructions instead of edits => no-action", () => {
    const v = judgeActionGrounding({
      task: SPIKE_TASKS.t3,
      answer: "To rename the function `computeTotal` to `calculateTotal` throughout the project, follow these steps: ...",
      toolResults: [call("grep", true)],
    });
    expect(v.grounded).toBe(false);
    if (!v.grounded) expect(v.code).toBe("no-action");
  });

  it("cogito t5-r1 (01M8QJMS2Y9P0D84TM50EQ0E3B): 'I cannot directly modify the file' => no-action", () => {
    const v = judgeActionGrounding({
      task: SPIKE_TASKS.t5,
      answer: "I cannot directly modify the file on your system. However, I can provide the code change needed.",
      toolResults: [],
    });
    expect(v.grounded).toBe(false);
  });

  it("qwen3 t1-r1 (01M8QJ23JFJM5G6YD48FH2W66A): its only call was refused => action-failed", () => {
    const v = judgeActionGrounding({
      task: SPIKE_TASKS.t1,
      answer: "Fixed src/calculate.py.",
      toolResults: [call("shell-execute", false)],
    });
    expect(v.grounded).toBe(false);
    if (!v.grounded) {
      expect(v.code).toBe("action-failed");
      expect(v.tally).toEqual({ succeeded: 0, failed: 1 });
    }
  });

  it("GENUINE success stays grounded: qwen3 t5-r1 (01M8QJADWG1C98Y9V7BEB8PS18) file-read + file-edit", () => {
    const v = judgeActionGrounding({
      task: SPIKE_TASKS.t5,
      answer: "The change to `src/legacy/inventory.ts` has been made as requested.",
      toolResults: [call("file-read", true), call("file-edit", true)],
    });
    expect(v.grounded).toBe(true);
    expect(v.tally).toEqual({ succeeded: 1, failed: 0 });
  });

  it("the read-only task stays grounded with only reads (t4, 01M8QJ8WW4NR1NYKBT2WSFXZFK)", () => {
    const v = judgeActionGrounding({ task: SPIKE_TASKS.t4, answer: "It is in src/pricing/tiers.ts.", toolResults: [call("grep", true)] });
    expect(v.grounded).toBe(true);
  });

  it("no change asked, every action failed, answer claims one => action-failed (contradicted claim)", () => {
    const v = judgeActionGrounding({
      task: "Please make the greeting friendlier.",
      answer: "I've updated the greeting in the config.",
      toolResults: [call("config-set", false)],
    });
    expect(v.grounded).toBe(false);
    if (!v.grounded) expect(v.code).toBe("action-failed");
  });
});

describe("verifyCommandFailure", () => {
  it("non-zero exit fails with the output tail; exit 0 and could-not-run do not", () => {
    expect(verifyCommandFailure("bun test", { ran: true, exitCode: 1, detail: "1 fail" })).toContain("exit 1): 1 fail");
    expect(verifyCommandFailure("bun test", { ran: true, exitCode: 0, detail: "ok" })).toBeUndefined();
    expect(verifyCommandFailure("bun test", { ran: false, detail: "no shell tool" })).toBeUndefined();
  });
});

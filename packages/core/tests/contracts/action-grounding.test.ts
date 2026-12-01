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

  it("'change dir' (navigate, i.e. cd) is not a mutation; renaming the dir still is (01M6Q8GS)", () => {
    // Verbatim task of run 01M6Q8GSPQ3Y526HCCTJCNE3X1 (cortex chat): a false
    // positive in rax-diagnose's ungrounded-success cause (2026-11-30).
    const task =
      "--- Conversation history ---\nUser: how many photos are in my photos dir?\nAssistant: **0**\n\nNo `photos` directory exists in the current sandboxed working directory (which is empty).\n\n--- Current message ---\nCan you change dir?";
    expect(requestedChange(task)).toBeUndefined();
    expect(requestedChange("Change directory to src and list the files.")).toBeUndefined();
    expect(requestedChange("Please change into the photos folder.")).toBeUndefined();
    expect(requestedChange("Change the dir name to archive.")).toBeDefined();
    expect(requestedChange("Change dir name to archive.")).toBeDefined();
    expect(requestedChange("Can you change the config?")).toBeDefined();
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

  it("an embedded or direct question about what changed is not a claim (01M7TDWE)", () => {
    // Verbatim final output of run 01M7TDWEHVQZ6M2RBS712EM8KZ (spawn-agent
    // failed): a false positive in rax-diagnose's ungrounded-success cause.
    const answer =
      "I apologize, it seems I made a mistake. I attempted to spawn an agent with a task that requires direct execution of shell commands and file system operations, which I am not equipped to do. My role is to provide information and activate skills, not to directly perform code modifications or run tests.\n\nHowever, I can still guide you through the process of updating the documentation by using the `update-docs` skill. I will break down the `update-docs` skill into actionable steps that you can perform.\n\nLet's start by determining what has changed in the codebase, as outlined in Step 1 of the `update-docs` skill. Please provide the output of the following commands:\n\n1. `git diff --name-only HEAD`\n2. `git diff --stat HEAD`\n3. `bun run repo test`\n\nOnce you provide this information, I can help you categorize the changes and guide you through the subsequent steps of updating the documentation.";
    expect(claimedChange(answer)).toBeUndefined();
    expect(claimedChange("Check which were modified since the last commit.")).toBeUndefined();
    expect(claimedChange("Has the config been updated?")).toBeUndefined();
    expect(claimedChange("Have you changed the tests?")).toBeUndefined();
    expect(claimedChange("I changed the config.")).toBeDefined();
    expect(claimedChange("Here is what was changed: the timeout is now 30s.")).toBeDefined();
    expect(claimedChange("The config has been updated. What else?")).toBeDefined();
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

  it("every built-in declared mutatesExternalState: false is read-only (trace 01M8QTCZ80: crypto-price grounded a failed page write)", () => {
    for (const t of ["crypto-price", "request_user_input", "scratchpad-read", "scratchpad-write"]) {
      expect(READ_ONLY_TOOLS.has(t)).toBe(true);
      expect(isActionTool(t)).toBe(false);
    }
    expect(tallyActionCalls([call("crypto-price", true), call("notion/notion-create-pages", false)])).toEqual({ succeeded: 0, failed: 1 });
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

describe("judgeActionGrounding — rax-diagnose false positives (2026-11-30)", () => {
  it("01M6Q8GS: 'Can you change dir?' answered with a no, zero actions => grounded", () => {
    const v = judgeActionGrounding({
      task: "--- Current message ---\nCan you change dir?",
      answer: "**No.** The environment enforces a fixed sandboxed working root.",
      toolResults: [],
    });
    expect(v.grounded).toBe(true);
  });

  it("01M7TDWE: failed spawn-agent, answer asks what has changed => grounded", () => {
    const v = judgeActionGrounding({
      task: "Dispatch a docs warden",
      answer: "Let's start by determining what has changed in the codebase. Please provide the output.",
      toolResults: [call("spawn-agent", false)],
    });
    expect(v.grounded).toBe(true);
  });
});

describe("external targets — the caller declares the run's mutating tools (2026-12-01)", () => {
  // Verbatim task of Cortex run 01M8QTCZ80WW9NVSETNA2QCXP3 (qwen3:4b): both
  // notion-create-pages calls failed, no page was made, the run ended
  // `success` and rax-diagnose said cause=none.
  const NOTION_TASK =
    "Find the current price of the major crypto currencies (BTC ,XRP, ETH, XLM) and research each currency market trends then create a markdown report in a new Notion page";
  const MUTATING = ["notion/notion-create-pages", "notion/notion-update-page", "notion/notion-move-pages"] as const;

  it("a weak verb aimed at a non-file target counts only when a mutating tool is declared", () => {
    expect(requestedChange(NOTION_TASK)).toBeUndefined();
    expect(requestedChange(NOTION_TASK, [])).toBeUndefined();
    expect(requestedChange(NOTION_TASK, MUTATING)).toBe("create a markdown report in a new Notion page");
    // Follow-up turn of run 01M8QM1ZDFZNFCQ3A87W046AAJ's conversation.
    expect(requestedChange("Add the sources to the page", MUTATING)).toBeDefined();
    expect(requestedChange("Add the sources to the page")).toBeUndefined();
  });

  it("external verbs (send, post, open a/an, file a/an) count only when a mutating tool is declared", () => {
    expect(requestedChange("Open an issue for the flaky test.", ["github/create-issue"])).toBeDefined();
    expect(requestedChange("Send the message to the team channel.", ["slack/post-message"])).toBeDefined();
    expect(requestedChange("Open an issue for the flaky test.")).toBeUndefined();
    expect(requestedChange("Send the message to the team channel.")).toBeUndefined();
  });

  it("answer-text requests stay not-a-request, with or without a mutating tool", () => {
    for (const tools of [undefined, ["file-write"]]) {
      expect(requestedChange("Write a summary of the crypto market.", tools)).toBeUndefined();
      expect(requestedChange("Write a function that reverses a string.", tools)).toBeUndefined();
      expect(requestedChange("Write a haiku about autumn.", tools)).toBeUndefined();
      expect(requestedChange("Send me a summary of the results.", tools)).toBeUndefined();
      expect(requestedChange("Do not create a new page. Explain the trends.", tools)).toBeUndefined();
    }
  });

  it("existing strong-verb and file-path verdicts do not depend on the list", () => {
    for (const t of [SPIKE_TASKS.t1, SPIKE_TASKS.t2, SPIKE_TASKS.t3, SPIKE_TASKS.t5]) {
      expect(requestedChange(t, ["file-edit"])).toEqual(requestedChange(t));
    }
    expect(requestedChange(SPIKE_TASKS.t4, ["file-edit"])).toBeUndefined();
    expect(requestedChange("Can you change dir?", ["file-edit"])).toBeUndefined();
  });

  it("a declared list decides which tools are actions; undeclared reads stop counting", () => {
    // A custom read tool core cannot know about: without the list it counts as an action.
    const calls = [call("weather-lookup", true), call("notion/notion-create-pages", false), call("notion/notion-create-pages", false)];
    expect(tallyActionCalls(calls)).toEqual({ succeeded: 1, failed: 2 });
    expect(tallyActionCalls(calls, MUTATING)).toEqual({ succeeded: 0, failed: 2 });
    // Meta and pseudo tools never count, even if listed.
    expect(tallyActionCalls([call("todo", true), call("system", true)], ["todo", "system"])).toEqual({ succeeded: 0, failed: 0 });
    // A listed tool counts even when the built-in set calls it read-only.
    expect(tallyActionCalls([call("http-get", true)], ["http-get"])).toEqual({ succeeded: 1, failed: 0 });
  });

  it("01M8QTCZ: the Notion run is action-failed with the list, grounded without it", () => {
    const answer = "Here is the markdown report on BTC, XRP, ETH and XLM market trends.";
    const toolResults = [call("crypto-price", true), call("notion/notion-create-pages", false), call("notion/notion-create-pages", false)];
    const flagged = judgeActionGrounding({ task: NOTION_TASK, answer, toolResults, mutatingTools: MUTATING });
    expect(flagged.grounded).toBe(false);
    if (!flagged.grounded) {
      expect(flagged.code).toBe("action-failed");
      expect(flagged.tally).toEqual({ succeeded: 0, failed: 2 });
    }
    expect(judgeActionGrounding({ task: NOTION_TASK, answer, toolResults }).grounded).toBe(true);
  });

  it("no mutating call at all => no-action; a successful page create => grounded", () => {
    const none = judgeActionGrounding({ task: NOTION_TASK, answer: "Report below.", toolResults: [call("web-search", true)], mutatingTools: MUTATING });
    expect(none.grounded).toBe(false);
    if (!none.grounded) expect(none.code).toBe("no-action");
    const done = judgeActionGrounding({
      task: NOTION_TASK,
      answer: "Created the page.",
      toolResults: [call("notion/notion-create-pages", false), call("notion/notion-create-pages", true)],
      mutatingTools: MUTATING,
    });
    expect(done.grounded).toBe(true);
  });
});

describe("verifyCommandFailure", () => {
  it("non-zero exit fails with the output tail; exit 0 and could-not-run do not", () => {
    expect(verifyCommandFailure("bun test", { ran: true, exitCode: 1, detail: "1 fail" })).toContain("exit 1): 1 fail");
    expect(verifyCommandFailure("bun test", { ran: true, exitCode: 0, detail: "ok" })).toBeUndefined();
    expect(verifyCommandFailure("bun test", { ran: false, detail: "no shell tool" })).toBeUndefined();
  });
});

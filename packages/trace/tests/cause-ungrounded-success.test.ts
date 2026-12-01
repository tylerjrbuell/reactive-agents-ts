// Run: bun test packages/trace/tests/cause-ungrounded-success.test.ts --timeout 15000
//
// `ungrounded-success` (coding-agent spike 2026-11-30, gap N1): a run reported
// `success` while its task asked for a change and its tool results show no
// successful action call. 23 graded spike failures were status=success and
// read `cause=none`. The verdict is @reactive-agents/core's
// `judgeActionGrounding` (one copy, shared with the runtime gate).
//
// Fixtures are the run-started / contract / tool / terminal events of three
// spike traces (results clipped to 120 chars, workspace paths scrubbed):
//   01M8QJCBYPV2HS2W9JF35574YK  "find the bug ... and fix it": 0 tool calls, success
//   01M8QJ657HJK3VYXGN8594VC9N  "Rename computeTotal ...": 1 grep call, success
//   01M8QJADWG1C98Y9V7BEB8PS18  "change restockThreshold ...": file-edit ok (genuine pass)
import { describe, it, expect } from "bun:test";
import { resolve } from "node:path";
import { analyzeCause, attributeFailure, causeDescription, causeNextActions, loadTrace } from "../src/index.js";
import type { Trace, TraceEvent } from "../src/index.js";
import { mk } from "./fixtures/mk-event.js";

const fixture = (name: string): Promise<Trace> => loadTrace(resolve(import.meta.dir, "fixtures", `${name}.jsonl`));

describe("analyzeCause — ungrounded-success (spike pins)", () => {
  it("01M8QJCB: a fix request with zero tool calls that reported success is ungrounded-success/no-action", async () => {
    const c = analyzeCause(await fixture("coding-spike-ungrounded-no-call"));
    expect(c.runId).toBe("01M8QJCBYPV2HS2W9JF35574YK");
    expect(c).toMatchObject({ cause: "ungrounded-success", subCause: "no-action", outcomeStatus: "success" });
    const text = c.evidence.map((e) => e.detail).join("\n");
    expect(text).toContain("fix it so all tests pass");
    expect(text).toContain("0 succeeded, 0 failed or refused");
  });

  it("01M8QJ65: a rename request whose only call was a read-only grep is ungrounded-success/no-action", async () => {
    const c = analyzeCause(await fixture("coding-spike-ungrounded-read-only"));
    expect(c.runId).toBe("01M8QJ657HJK3VYXGN8594VC9N");
    // It wins over the verifier soft-fail warning the run also carries.
    expect(c).toMatchObject({ cause: "ungrounded-success", subCause: "no-action" });
    const text = c.evidence.map((e) => e.detail).join("\n");
    expect(text).toContain("Rename the function computeTotal");
    expect(text).toContain("1 non-action call(s) (grep)");
  });

  it("01M8QJAD: the genuine pass (file-edit ok) is not ungrounded", async () => {
    const c = analyzeCause(await fixture("coding-spike-grounded-edit"));
    expect(c.runId).toBe("01M8QJADWG1C98Y9V7BEB8PS18");
    expect(c.cause).toBe("none");
  });

  it("a failed run is never relabelled", async () => {
    const t = await fixture("coding-spike-ungrounded-no-call");
    const events = t.events.map((e) => (e.kind === "run-completed" ? mk({ ...e, status: "failure", outcome: { ...e.outcome, success: false, status: "failed" } }) : e));
    expect(analyzeCause({ runId: t.runId, events }).cause).not.toBe("ungrounded-success");
  });

  it("has words and a next step", () => {
    expect(causeDescription("ungrounded-success").length).toBeGreaterThan(0);
    expect(causeNextActions({ runId: "r", cause: "ungrounded-success", subCause: "no-action", confidence: "probable", evidence: [], missing: [], outcomeStatus: "success" }).length).toBeGreaterThan(0);
  });
});

// Cortex pins (2026-12-01). Fixtures keep the run-started task, contract,
// tool surface, tool calls (results clipped to 120 chars), the terminal guards
// and run-completed (output clipped to 200 chars); config, wire and LLM events
// are dropped. Task: "... then create a markdown report in a new Notion page".
//   01M8R0GZ  no page-writing tool on the surface, 8 web-search calls, report in chat
//   01M8QTCZ  crypto-price + web-search ok, notion/notion-create-pages failed twice
//             (argument validation), dispatcher early stop, report in chat
describe("analyzeCause — ungrounded-success on non-file targets (Cortex pins)", () => {
  it("01M8R0GZ: a page request answered in chat from reads alone is ungrounded-success/no-action", async () => {
    const c = analyzeCause(await fixture("cortex-notion-no-write-tool-answer-in-chat"));
    expect(c.runId).toBe("01M8R0GZ8TD537S4GS161SNCJW");
    expect(c).toMatchObject({ cause: "ungrounded-success", subCause: "no-action", confidence: "probable" });
    const text = c.evidence.map((e) => e.detail).join("\n");
    expect(text).toContain("create a markdown report in a new notion page");
    expect(text).toContain("8 non-action call(s) (web-search)");
    expect(c.missing.join("\n")).toContain("declared tool effects");
  });

  it("01M8QTCZ: the failed page writes are action-failed once the run's other success is a read", async () => {
    // crypto-price is a built-in read (mutatesExternalState: false) that core's
    // READ_ONLY_TOOLS does not list yet; this pins the verdict without it.
    const t = await fixture("cortex-notion-write-failed-answer-in-chat");
    const events = t.events.filter((e) => !((e.kind === "tool-call-start" || e.kind === "tool-call-end") && e.toolName === "crypto-price"));
    const c = analyzeCause({ runId: t.runId, events });
    expect(c).toMatchObject({ cause: "ungrounded-success", subCause: "action-failed" });
    const text = c.evidence.map((e) => e.detail).join("\n");
    expect(text).toContain("create a markdown report in a new Notion page");
    expect(text).toContain("0 succeeded, 2 failed or refused");
  });

  // Known gap: core's READ_ONLY_TOOLS omits crypto-price, so its success
  // grounds the run. When core lists it, this starts passing: turn it into `it`.
  it.failing("01M8QTCZ as recorded reads ungrounded-success/action-failed (needs crypto-price in core READ_ONLY_TOOLS)", async () => {
    const c = analyzeCause(await fixture("cortex-notion-write-failed-answer-in-chat"));
    expect(c).toMatchObject({ cause: "ungrounded-success", subCause: "action-failed" });
  });
});

describe("attributeFailure — ungrounded-success is a harness failure", () => {
  it("01M8QJCB attributes to harness:ungrounded-success, not not-failed", async () => {
    const a = attributeFailure(await fixture("coding-spike-ungrounded-no-call"));
    expect(a).toMatchObject({ verdict: "harness", reason: "harness:ungrounded-success" });
    expect(a.cause).toBe("ungrounded-success/no-action");
  });

  it("the genuine pass stays not-failed", async () => {
    expect(attributeFailure(await fixture("coding-spike-grounded-edit")).verdict).toBe("not-failed");
  });
});

// ─── Synthetic edges ────────────────────────────────────────────────────────

let seq = 0;
const base = (iter = 0) => ({ runId: "r1", iter, seq: seq++, timestamp: 1000 + seq });
const started = (task: string) => mk({ ...base(-1), kind: "run-started", task, model: "m", provider: "ollama", config: {} });
const tool = (toolName: string, ok: boolean): TraceEvent[] => [
  mk({ ...base(1), kind: "tool-call-start", toolName }),
  mk({ ...base(1), kind: "tool-call-end", toolName, ok }),
];
const gate = (toolName: string) => mk({ ...base(1), kind: "guard-fired", guard: "tool-gate", outcome: "block", reason: `${toolName} was not run`, metadata: { toolName } });
const done = (output: string): TraceEvent[] => [
  mk({ ...base(1), kind: "guard-fired", guard: "deliverable_decision", outcome: "pass", reason: "verified" }),
  mk({ ...base(1), kind: "guard-fired", guard: "terminal_decision", outcome: "terminate", reason: "end_turn", metadata: { terminatedBy: "end_turn", status: "done", authority: "model-final" } }),
  mk({ ...base(-1), kind: "run-completed", status: "success", terminatedBy: "end_turn", output, totalTokens: 1, totalCostUsd: 0, durationMs: 1, outcome: { authority: "model-final", status: "completed", success: true } }),
];
const graded = (passed: boolean) =>
  mk({ ...base(-1), kind: "eval-graded", score: passed ? 1 : 0, passed, threshold: 1, checks: [{ name: "file changed", passed }], grader: "verifiable", taskId: "t1", source: "trace-regrade" });
const run = (events: TraceEvent[]): Trace => ({ runId: "r1", events });

describe("analyzeCause — ungrounded-success edges", () => {
  it("every action call failed: action-failed, with the failed count", () => {
    const c = analyzeCause(run([started("Add a greet() function to src/strings.ts."), ...tool("file-write", false), ...tool("file-write", false), ...done("greet() was successfully added to src/strings.ts.")]));
    expect(c).toMatchObject({ cause: "ungrounded-success", subCause: "action-failed" });
    expect(c.evidence.map((e) => e.detail).join("\n")).toContain("0 succeeded, 2 failed or refused");
  });

  it("a tool-gate refusal counts as a refused action, never a success", () => {
    const c = analyzeCause(run([started("Fix the off-by-one in src/a.ts."), gate("file-edit"), ...done("I fixed it.")]));
    expect(c).toMatchObject({ cause: "ungrounded-success", subCause: "action-failed" });
    expect(c.evidence.map((e) => e.detail).join("\n")).toContain("1 refused");
  });

  it("no change asked and no claim: a question answered from reads stays none", () => {
    expect(analyzeCause(run([started("What does src/a.ts export?"), ...tool("file-read", true), ...done("It exports f.")])).cause).toBe("none");
  });

  it("a passing grade wins: the grader saw the change land", () => {
    expect(analyzeCause(run([started("Fix the bug in src/a.ts."), ...done("Done."), graded(true)])).cause).not.toBe("ungrounded-success");
  });

  it("a failing grade keeps ungrounded-success (the process fault) and cites the grade, decisive", () => {
    const c = analyzeCause(run([started("Fix the bug in src/a.ts."), ...done("Done."), graded(false)]));
    expect(c).toMatchObject({ cause: "ungrounded-success", confidence: "decisive" });
    expect(c.evidence.some((e) => e.eventKind === "eval-graded")).toBe(true);
  });

  it("calls whose outcome the trace never recorded are not judged (a start with no end)", () => {
    const c = analyzeCause(run([started("Fix the bug in src/a.ts."), mk({ ...base(1), kind: "tool-call-start", toolName: "file-edit" }), ...done("Fixed.")]));
    expect(c.cause).not.toBe("ungrounded-success");
  });

  it("no recorded current turn: the text after the last current-message marker is read, not the history (01M6FECY)", () => {
    const task = "--- Conversation history ---\nUser: apply the patch to src/a.ts\n\n--- Current message ---\nWhat harness design is converging?";
    expect(analyzeCause(run([started(task), ...tool("web-search", true), ...done("The Code paradigm.")])).cause).toBe("none");
    const ask = "--- Conversation history ---\nUser: hi\n\n--- Current message ---\nWrite alpha into notes.txt using file-write.";
    expect(analyzeCause(run([started(ask), ...done("Done.")])).cause).toBe("ungrounded-success");
  });

  it("a utility call (origin cortex-utility) is not judged: its task is a harness prompt (01M7699B)", () => {
    const s = mk({ ...base(-1), kind: "run-started", task: "Summarize. If a heading is empty, replace it with your content: None.", model: "m", provider: "ollama", config: {}, origin: "cortex-utility" });
    expect(analyzeCause(run([s, ...done("## Goal\n- None.")])).cause).toBe("none");
  });

  it("a surface-less trace stays file-centric: a page request with only reads is not judged", () => {
    expect(analyzeCause(run([started("Create a report in a new page."), ...tool("web-search", true), ...done("# Report")])).cause).toBe("none");
  });

  it("only the current turn of a chat task is read", () => {
    const events = [
      started("user: Fix src/a.ts please.\nassistant: done\nuser: thanks, what changed?"),
      mk({ ...base(-1), kind: "contract-compiled", currentTurn: { offset: 43, historyStripped: true }, deliverables: [], requirements: [], horizon: "single" }),
      ...done("It now returns early."),
    ];
    expect(analyzeCause(run(events)).cause).toBe("none");
  });
});

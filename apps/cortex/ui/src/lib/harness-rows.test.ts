/**
 * Harness rows over events trimmed from a real run (a Notion agent whose
 * `notion-create-pages` failed twice, was redirected, hit `dispatcher_early_stop`
 * and still ended `success`).
 */
import { describe, expect, test } from "bun:test";
import type { TraceEvent } from "@reactive-agents/trace";
import { HARNESS_RULE_KINDS, harnessRowOf, withHarnessRows } from "./harness-rows.js";
import { categoryOf, type TimelineRow } from "./stores/timeline-filter.js";

const ev = (e: Record<string, unknown>): TraceEvent => ({ runId: "r", timestamp: 1, iter: 3, seq: 1, ...e }) as unknown as TraceEvent;

const NOTION = "notion/notion-create-pages";
const decision = ev({
  kind: "decision-evaluated",
  decisionType: "tool-failure-redirect",
  confidence: 0,
  reason: `"${NOTION}" has failed 2 consecutive times — try a different approach or tool`,
});
const redirect = ev({
  kind: "harness-signal-injected",
  signalKind: "redirect",
  origin: "loop/iterate-pass.ts:710:repeated-identical-failure",
  contentPreview: `Recovery required: prior tool path failed (${NOTION}). Try an alternate path now: notion/notion-update-page. Do not finalize yet. (1/2)`,
  contentLen: 152,
  metadata: { trigger: "repeated-identical-failure", toolName: NOTION },
});
const earlyStop = ev({
  kind: "guard-fired",
  guard: "dispatcher_early_stop",
  outcome: "block",
  reason: "dispatcher_early_stop",
  metadata: { evaluatorReason: `"${NOTION}" failed 2 times; redirect nudge was ignored`, counter: "iteration", observed: 3, threshold: 16 },
});
const pendingBatch = ev({ kind: "guard-fired", guard: "pending_batch", outcome: "warn", reason: "dropped", metadata: { calls: [NOTION], terminatedBy: "end_turn" } });
const parallelNudge = ev({ kind: "harness-signal-injected", signalKind: "nudge", origin: "parallel-tool-hint", contentPreview: "issue all tool calls", contentLen: 20 });

describe("harnessRowOf (one rule per kind)", () => {
  test("tool-failure-redirect decision -> a redirect row with the framework's reason and the tool", () => {
    const r = harnessRowOf(decision, 3);
    expect(r).toMatchObject({ kind: "redirect", severity: "warn", loop: 3, relatedToolName: NOTION });
    expect(r?.reason).toContain("failed 2 consecutive times");
    expect(r?.title).toContain("Redirect");
  });

  test("a redirect signal is a redirect row; a routine nudge is not a harness row", () => {
    const r = harnessRowOf(redirect, 3);
    expect(r).toMatchObject({ kind: "redirect", relatedToolName: NOTION });
    expect(r?.reason).toContain("Try an alternate path now");
    expect(harnessRowOf(parallelNudge, 3)).toBeUndefined();
  });

  test("dispatcher_early_stop is a bad early-stop row worded by the evaluator's reason", () => {
    const r = harnessRowOf(earlyStop, 4);
    expect(r).toMatchObject({ kind: "early-stop", severity: "bad", loop: 4 });
    expect(r?.reason).toContain("redirect nudge was ignored");
  });

  test("pending_batch names the calls that never ran", () => {
    const r = harnessRowOf(pendingBatch, 5);
    expect(r).toMatchObject({ kind: "dropped-calls", severity: "warn", relatedToolName: NOTION });
    expect(r?.reason).toContain(NOTION);
  });

  test("loop and grounding guards map; a passing guard never does", () => {
    expect(harnessRowOf(ev({ kind: "guard-fired", guard: "repetition_guard", outcome: "redirect", reason: "same call 3 times" }), 2)).toMatchObject({ kind: "loop" });
    expect(harnessRowOf(ev({ kind: "guard-fired", guard: "action_grounding", outcome: "warn", reason: "answer cites no tool result" }), 2)).toMatchObject({ kind: "grounding" });
    expect(harnessRowOf(ev({ kind: "guard-fired", guard: "repetition_guard", outcome: "pass", reason: "ok" }), 2)).toBeUndefined();
    expect(harnessRowOf(ev({ kind: "guard-fired", guard: "exit_gate", outcome: "pass", reason: "end_turn" }), 2)).toBeUndefined();
  });

  test("verifier: a failed verdict is bad, a passed one is info", () => {
    expect(harnessRowOf(ev({ kind: "verifier-verdict", verified: false, summary: "final-answer: 2 checks failed", terminal: true, action: "final-answer", source: "kernel", checks: [] }), 4)).toMatchObject({ kind: "verifier", severity: "bad" });
    expect(harnessRowOf(ev({ kind: "verifier-verdict", verified: true, summary: "final-answer: 12 checks passed", terminal: true, action: "final-answer", source: "kernel", checks: [] }), 4)).toMatchObject({ kind: "verifier", severity: "info" });
  });

  test("verifier: a warn-only verdict is a warning row, never bad; reject and a missing severity stay bad", () => {
    const base = { kind: "verifier-verdict", verified: false, summary: "1 check warned", terminal: true, action: "final-answer", source: "runtime" };
    const warn = harnessRowOf(ev({ ...base, severity: "warn", checks: [{ name: "a", passed: false, severity: "warn" }] }), 4);
    expect(warn).toMatchObject({ kind: "verifier", severity: "warn" });
    expect(warn?.title).toContain("Verified with warnings");
    expect(harnessRowOf(ev({ ...base, severity: "reject", checks: [] }), 4)).toMatchObject({ severity: "bad" });
    expect(harnessRowOf(ev({ ...base, checks: [] }), 4)).toMatchObject({ severity: "bad" });
  });

  test("unknown kinds, unknown decision types and partial payloads are ignored, never thrown", () => {
    expect(harnessRowOf(ev({ kind: "entropy-scored" }), 1)).toBeUndefined();
    expect(harnessRowOf(ev({ kind: "decision-evaluated", decisionType: "something-new", reason: "x" }), 1)).toBeUndefined();
    expect(harnessRowOf(ev({ kind: "guard-fired" }), 1)).toBeUndefined();
    expect(harnessRowOf(ev({ kind: "harness-signal-injected" }), 1)).toBeUndefined();
    expect(harnessRowOf(ev({ kind: "verifier-verdict" }), 1)).toBeUndefined();
    expect(harnessRowOf(ev({ kind: "guard-fired", guard: "pending_batch", outcome: "warn" }), 1)).toMatchObject({ kind: "dropped-calls" });
  });

  test("the rule table lists every kind it reads", () => {
    expect([...HARNESS_RULE_KINDS].sort()).toEqual(["decision-evaluated", "guard-fired", "harness-signal-injected", "verifier-verdict"]);
  });

  test("categoryOf puts a mapped event in the harness category, an unmapped control event stays control", () => {
    expect(categoryOf(earlyStop)).toBe("harness");
    expect(categoryOf(decision)).toBe("harness");
    expect(categoryOf(ev({ kind: "strategy-switched" }))).toBe("control");
    expect(categoryOf(ev({ kind: "guard-fired", guard: "exit_gate", outcome: "pass", reason: "end_turn" }))).toBe("control");
  });
});

const toolEnd = (seq: number, toolName: string, ok: boolean, iter: number): TimelineRow => {
  const trace = ev({ kind: "tool-call-end", toolName, ok, iter, seq, ...(ok ? {} : { error: "Input validation error: pages.0 expected object" }) });
  return { id: `${seq}-tool-call-end`, seq, ts: seq, iteration: iter, category: "tool", kind: "tool-call-end", title: `tool ${toolName}`, trace };
};
const rowOf = (trace: TraceEvent, seq: number, iter: number): TimelineRow => ({
  id: `${seq}-${trace.kind}`, seq, ts: seq, iteration: iter, category: categoryOf(trace), kind: trace.kind, title: trace.kind, trace,
});

describe("withHarnessRows", () => {
  test("two consecutive failures of one tool collapse into one streak row with the count", () => {
    const out = withHarnessRows([toolEnd(1, NOTION, false, 1), toolEnd(2, NOTION, false, 2)]);
    const streaks = out.filter((r) => r.kind === "harness-failure-streak");
    expect(streaks).toHaveLength(1);
    expect(streaks[0]).toMatchObject({ category: "harness", iteration: 2 });
    expect(streaks[0]?.harness).toMatchObject({ kind: "failure-streak", count: 2, relatedToolName: NOTION, loop: 2 });
    expect(streaks[0]?.title).toContain("2 times in a row");
    expect(streaks[0]?.harness?.reason).toContain("Input validation error");
    // The streak sits right after the failure that made it a streak; the tool rows are kept.
    expect(out.map((r) => r.kind)).toEqual(["tool-call-end", "tool-call-end", "harness-failure-streak"]);
  });

  test("a third failure grows the same row; a success or another tool ends the streak; one failure is no streak", () => {
    const three = withHarnessRows([toolEnd(1, "a", false, 1), toolEnd(2, "a", false, 1), toolEnd(3, "a", false, 2)]).filter((r) => r.kind === "harness-failure-streak");
    expect(three).toHaveLength(1);
    expect(three[0]?.harness?.count).toBe(3);
    expect(three[0]?.harness?.severity).toBe("bad");

    const broken = withHarnessRows([toolEnd(1, "a", false, 1), toolEnd(2, "a", true, 1), toolEnd(3, "a", false, 2)]);
    expect(broken.some((r) => r.kind === "harness-failure-streak")).toBe(false);
    const other = withHarnessRows([toolEnd(1, "a", false, 1), toolEnd(2, "b", false, 1)]);
    expect(other.some((r) => r.kind === "harness-failure-streak")).toBe(false);
  });

  test("a mapped event row gets its harness row and the harness title; the Notion sequence reads end to end", () => {
    const out = withHarnessRows([
      toolEnd(1, NOTION, false, 1),
      toolEnd(2, NOTION, false, 2),
      rowOf(decision, 3, 3),
      rowOf(redirect, 4, 3),
      rowOf(earlyStop, 5, 3),
      rowOf(parallelNudge, 6, 3),
    ]);
    const harness = out.filter((r) => r.category === "harness").map((r) => r.harness?.kind);
    expect(harness).toEqual(["failure-streak", "redirect", "redirect", "early-stop"]);
    const stop = out.find((r) => r.harness?.kind === "early-stop");
    expect(stop?.title).toContain("redirect nudge was ignored");
    expect(stop?.harness?.loop).toBe(3);
    expect(out.find((r) => r.id === "6-harness-signal-injected")?.harness).toBeUndefined();
  });

  test("does not emit a failure-streak row for replaced calls (tool-policy / repetition-guard)", () => {
    const replacedEnd = (seq: number, iter: number): TimelineRow => {
      const trace = ev({ kind: "tool-call-end", toolName: "todo", ok: false, replaced: "tool-policy", iter, seq, error: "todo was not run: it had no arguments (required: action)." });
      return { id: `${seq}-tool-call-end`, seq, ts: seq, iteration: iter, category: "tool", kind: "tool-call-end", title: "tool todo", trace };
    };
    const out = withHarnessRows([replacedEnd(1, 1), replacedEnd(2, 2), replacedEnd(3, 3)]);
    expect(out.some((r) => r.kind === "harness-failure-streak")).toBe(false);
  });
});

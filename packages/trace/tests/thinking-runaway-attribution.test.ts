import { describe, it, expect } from "bun:test";
import { analyzeCause, attributeFailure, causeDescription, causeNextActions } from "../src/index.js";
import type { Trace, TraceEvent } from "../src/index.js";
import { mk } from "./fixtures/mk-event.js";

let seq = 0;
const base = (iter = 1) => ({ runId: "tr1", iter, seq: seq++, timestamp: 1000 + seq });
const started = (task = "Summarize the report and write summary.txt") =>
  mk({ ...base(-1), kind: "run-started", task, model: "qwen3:4b", provider: "ollama", config: {} });
const surface = (visible: readonly string[] = ["file-read", "file-write"]) =>
  mk({ ...base(1), kind: "tool-surface-resolved", visible, callable: visible, reasons: [] });
const runawayGuard = (exhausted: boolean, recoveryCount = exhausted ? 2 : 1) =>
  mk({
    ...base(1),
    kind: "guard-fired",
    guard: "runaway_recovery",
    outcome: "block",
    reason: "post-runaway-no-escalate",
    metadata: { cause: "post-runaway-no-escalate", contentChars: 8000, toolCallCount: 0, outputTokens: 2048, recoveryCount, exhausted },
  });
const runawaySignal = (exhausted: boolean) =>
  mk({
    ...base(1),
    kind: "harness-signal-injected",
    signalKind: exhausted ? "block" : "redirect",
    origin: "thinking-runaway",
    contentPreview: exhausted
      ? "thinking runaway repeated after a retry: run failed"
      : "thinking runaway: retry at the same output budget with a recovery turn and thinking off",
    metadata: { cause: "max-tokens", thinkingChars: 12000, outputTokens: 7200, attempt: exhausted ? 2 : 1, exhausted },
  });
const completedRunaway = (extra: Record<string, unknown> = {}) =>
  mk({
    ...base(-1),
    kind: "run-completed",
    status: "failure",
    terminatedBy: "thinking_runaway",
    error: "thinking runaway: post-runaway recovery truncated at output budget without completing a tool call or final answer",
    output: "Partial findings salvaged from 1 successful tool call(s):\n\n[file-read]\n...",
    totalTokens: 14344,
    totalCostUsd: 0,
    durationMs: 72000,
    outcome: {
      status: "failed",
      terminatedBy: "thinking_runaway",
      provenance: "model-synthesis",
      verdict: null,
      answerSatisfied: false,
      success: false,
      authority: "unclassified:thinking_runaway",
    },
    ...extra,
  });
const run = (events: TraceEvent[]): Trace => ({ runId: "tr1", events });

describe("thinking_runaway cause and attribution", () => {
  it("classifies terminatedBy=thinking_runaway with exhausted runaway_recovery guard cleanly", () => {
    const t = run([
      started(),
      surface(),
      runawaySignal(false),
      runawayGuard(false, 1),
      runawayGuard(true, 2),
      completedRunaway(),
    ]);
    const c = analyzeCause(t);
    expect(c).toMatchObject({
      cause: "stall-no-progress",
      subCause: "thinking-runaway",
      confidence: "decisive",
    });
    const detail = c.evidence.map((e) => e.detail).join(" | ");
    expect(detail).toContain("runaway_recovery");
    expect(detail).toContain("thinking_runaway");
    expect(causeDescription(c.cause, c.subCause)).toContain("output budget");
    expect(causeNextActions(c).length).toBeGreaterThan(0);

    const a = attributeFailure(t);
    expect(a.verdict).toBe("model");
    expect(a.reason).toBe("model:stall-no-progress");
    expect(a.cause).toBe("stall-no-progress/thinking-runaway");
  });

  it("classifies terminatedBy=thinking_runaway even without guard/signal events", () => {
    const t = run([started(), completedRunaway()]);
    const c = analyzeCause(t);
    expect(c).toMatchObject({ cause: "stall-no-progress", subCause: "thinking-runaway", confidence: "decisive" });
    const a = attributeFailure(t);
    expect(a.verdict).toBe("model");
    expect(a.reason).toBe("model:stall-no-progress");
    expect(a.cause).toBe("stall-no-progress/thinking-runaway");
  });

  it("classifies exhausted thinking-runaway block signal when no deliverable was salvaged", () => {
    const t = run([
      started(),
      surface(),
      runawaySignal(false),
      runawaySignal(true),
      mk({
        ...base(-1),
        kind: "run-completed",
        status: "failure",
        terminatedBy: "failed",
        error: "thinking runaway: the model spent its output budget reasoning and produced no answer",
        totalTokens: 14000,
        totalCostUsd: 0,
        durationMs: 65000,
        outcome: { status: "failed", terminatedBy: "failed", provenance: "none", verdict: null, answerSatisfied: false, success: false },
      }),
    ]);
    const c = analyzeCause(t);
    expect(c).toMatchObject({ cause: "stall-no-progress", subCause: "thinking-runaway", confidence: "decisive" });
    const a = attributeFailure(t);
    expect(a.verdict).toBe("model");
    expect(a.reason).toBe("model:stall-no-progress");
  });

  it("does not misclassify thinking_runaway with failed grader file check as harness:completeness-blind", () => {
    const t = run([
      started(),
      surface(),
      runawayGuard(true, 2),
      completedRunaway(),
      mk({
        ...base(-1),
        kind: "eval-graded",
        grader: "verifiable",
        taskId: "rw-6",
        score: 0.714,
        passed: false,
        threshold: 1,
        checks: [{ name: "summary.txt exists", passed: false }],
      }),
    ]);
    const a = attributeFailure(t);
    expect(a.verdict).toBe("model");
    expect(a.reason).toBe("model:stall-no-progress");
    expect(a.cause).toBe("stall-no-progress/thinking-runaway");
  });

  it("boundary: a recovered runaway that later succeeded is not classified as thinking-runaway", () => {
    const t = run([
      started("What is 2 + 2?"),
      surface(),
      runawaySignal(false),
      runawayGuard(false, 1),
      mk({
        ...base(-1),
        kind: "run-completed",
        status: "success",
        terminatedBy: "final_answer",
        output: "Done",
        totalTokens: 5000,
        totalCostUsd: 0,
        durationMs: 12000,
        outcome: { status: "completed", terminatedBy: "final_answer", provenance: "model-final", verdict: null, answerSatisfied: true, success: true },
      }),
    ]);
    expect(analyzeCause(t).cause).toBe("none");
    expect(attributeFailure(t).verdict).toBe("not-failed");
  });
});

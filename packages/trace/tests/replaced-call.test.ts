// A replaced call (the harness answered the model's call itself; the tool did
// not run) reaches the trace marked, and no reader counts it as a tool failure
// (P7 2026-12-10: 3 of 5 wrong diagnoses were replaced calls read as failures).
import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import type { AgentEvent } from "@reactive-agents/core";
import {
  analyzeCause, attributeFailure, isReplacedCall, loadTrace, parseTrace, replacedReasonOf, toTraceEvent,
} from "../src/index.js";
import type { ToolCallEvent, Trace, TraceEvent } from "../src/index.js";
import { mk } from "./fixtures/mk-event.js";

let seq = 0;
const base = (iter = 0) => ({ runId: "r1", iter, seq: seq++, timestamp: 1000 + seq });
const started = () => mk({ ...base(-1), kind: "run-started", task: "t", model: "m", provider: "ollama", config: {} });
const failedRun = (): TraceEvent[] => [
  mk({ ...base(1), kind: "guard-fired", guard: "terminal_decision", outcome: "terminate", reason: "x", metadata: { terminatedBy: "x", status: "done", authority: "model-final" } }),
  mk({ ...base(-1), kind: "run-completed", status: "failure", terminatedBy: "x", totalTokens: 1, totalCostUsd: 0, durationMs: 1 }),
];
const end = (toolName: string, ok: boolean, args: unknown, extra: Record<string, unknown> = {}): ToolCallEvent =>
  mk({ ...base(), kind: "tool-call-end", toolName, ok, args, ...extra }) as ToolCallEvent;
const trace = (events: TraceEvent[]): Trace => ({ runId: "r1", events });

const completed = (extra: Partial<Extract<AgentEvent, { _tag: "ToolCallCompleted" }>>): AgentEvent => ({
  _tag: "ToolCallCompleted", taskId: "r1", toolName: "file-read", callId: "c1", durationMs: 0, success: false, ...extra,
});

describe("tool-call-end carries the ToolCallCompleted outcome markers", () => {
  it("normalize keeps replaced, notExecuted, failureKind and initiator, and they survive a JSONL round trip", () => {
    const ev = toTraceEvent(completed({ error: "refused", replaced: "tool-policy", notExecuted: true, failureKind: "not-executed", initiator: "harness" }), 7);
    expect(ev).toMatchObject({ kind: "tool-call-end", replaced: "tool-policy", notExecuted: true, failureKind: "not-executed", initiator: "harness" });
    const back = parseTrace(JSON.stringify(ev));
    expect(back.skipped).toEqual({});
    expect(back.events[0]).toMatchObject({ replaced: "tool-policy", notExecuted: true, failureKind: "not-executed", initiator: "harness" });
  });

  it("a duplicate replay keeps replaced on a successful call", () => {
    const ev = toTraceEvent(completed({ success: true, result: "42", replaced: "duplicate-replay" }), 1);
    expect(ev).toMatchObject({ ok: true, replaced: "duplicate-replay" });
  });

  it("absent markers stay absent", () => {
    const ev = toTraceEvent(completed({ success: true, result: "42" }), 1) as ToolCallEvent;
    expect("replaced" in ev || "notExecuted" in ev || "failureKind" in ev || "initiator" in ev).toBe(false);
  });

  it("a replaced value outside the closed set fails the tool-call-end schema", () => {
    const line = JSON.stringify({ kind: "tool-call-end", runId: "r1", timestamp: 1, iter: 0, seq: 0, toolName: "x", replaced: "made-up" });
    expect(parseTrace(line).skipped).toEqual({ "schema:tool-call-end": 1 });
  });
});

describe("replacedReasonOf", () => {
  it("reads the structured field first", () => {
    expect(replacedReasonOf(end("file-read", false, {}, { replaced: "write-before-read", error: "⚠️ You have already called file-read 3 times." }))).toBe("write-before-read");
  });

  it.each([
    ["⚠️ You have already called file-read 4 times. Stop repeating this tool.", "repetition-guard"],
    ["⚠️ BLOCKED: file-write already executed successfully in a prior pass.", "duplicate-refusal"],
    ["⚠️ file-write already ran successfully with these exact arguments, so this call would make the same change again.", "duplicate-refusal"],
    ["Not written: out.txt depends on in.txt, which you read in this same round, so its value was not yet known.", "write-before-read"],
    ["42 [Already done — do NOT repeat. Still outstanding: write the file ./out-2.txt.]", "duplicate-replay"],
  ] as const)("old trace: classifies the notice %p (in error and in result)", (text, reason) => {
    expect(replacedReasonOf(end("t", false, {}, { error: text }))).toBe(reason);
    expect(replacedReasonOf(end("t", true, {}, { result: text }))).toBe(reason);
  });

  it("a missing tool, a real tool error and a start event are not replaced calls", () => {
    expect(isReplacedCall(end("t", false, {}, { error: 'Tool "t" is not available in this run. Use EXACT tool names.' }))).toBe(false);
    expect(isReplacedCall(end("t", false, {}, { error: "ENOENT: no such file" }))).toBe(false);
    expect(isReplacedCall(mk({ ...base(), kind: "tool-call-start", toolName: "t", replaced: "tool-policy" }) as ToolCallEvent)).toBe(false);
  });
});

describe("cause does not count replaced calls as tool failures", () => {
  const dupRefusal = (extra: Record<string, unknown>) => end("file-read", false, { path: "a" }, extra);

  it("two identical structured duplicate refusals are not tool-failure/repeated-identical-call", () => {
    const t = trace([started(), dupRefusal({ replaced: "duplicate-refusal", error: "refused" }), dupRefusal({ replaced: "duplicate-refusal", error: "refused" }), ...failedRun()]);
    expect(analyzeCause(t).cause).not.toBe("tool-failure");
  });

  it("old trace: two identical '[Already done' notices are not tool-failure", () => {
    const note = "42 [Already done — do NOT repeat. Still outstanding: write ./out.txt.]";
    const t = trace([started(), dupRefusal({ error: note }), dupRefusal({ error: note }), ...failedRun()]);
    expect(analyzeCause(t).cause).not.toBe("tool-failure");
  });

  it("a replaced first failure then a different success is not wrong-tool-arg", () => {
    const t = trace([started(), dupRefusal({ replaced: "duplicate-refusal", error: "refused" }), end("file-write", true, { path: "b" }), ...failedRun()]);
    expect(analyzeCause(t).cause).not.toBe("wrong-tool-arg");
  });

  it("control: the same calls as real tool errors still read as tool failures", () => {
    const rep = trace([started(), dupRefusal({ error: "ENOENT" }), dupRefusal({ error: "ENOENT" }), ...failedRun()]);
    expect(analyzeCause(rep)).toMatchObject({ cause: "tool-failure", subCause: "repeated-identical-call" });
    const arg = trace([started(), dupRefusal({ error: "ENOENT" }), end("file-write", true, { path: "b" }), ...failedRun()]);
    expect(analyzeCause(arg).cause).toBe("wrong-tool-arg");
  });

  it("policy-denied keeps every real call: marking the refusals tool-policy does not remove the verdict", async () => {
    const t = await loadTrace(join(import.meta.dir, "fixtures", "cortex-policy-denied-abstain.jsonl"));
    const marked: Trace = { ...t, events: t.events.map((e) => (e.kind === "tool-call-end" && e.ok === false ? { ...e, replaced: "tool-policy" as const } : e)) };
    expect(analyzeCause(marked)).toMatchObject({ cause: "tool-failure", subCause: "policy-denied" });
    expect(attributeFailure(marked)).toMatchObject({ verdict: "environment", reason: "environment:tool-failure" });
  });
});

describe("old entropy-scored lines load (fields the writer derives are filled at load)", () => {
  it("a pre-2026-09-14 line with only composite and sources loads with the writer's derivation", () => {
    const line = JSON.stringify({ kind: "entropy-scored", runId: "r1", timestamp: 1, iter: 0, seq: 0, composite: 0.6, sources: { token: null, structural: 0.8, semantic: 0, behavioral: 0.4, contextPressure: 0 } });
    const t = parseTrace(line);
    expect(t.skipped).toEqual({});
    expect(t.events[0]).toMatchObject({ sourcesPresent: 3, confidence: "low", trajectoryShape: "unknown", modelTier: "unknown" });
  });

  it("a line with malformed sources is still skipped", () => {
    const line = JSON.stringify({ kind: "entropy-scored", runId: "r1", timestamp: 1, iter: 0, seq: 0, composite: 0.6, sources: { token: "x" } });
    expect(parseTrace(line).skipped).toEqual({ "schema:entropy-scored": 1 });
  });
});

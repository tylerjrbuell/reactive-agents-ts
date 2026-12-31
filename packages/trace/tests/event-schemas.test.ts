// Per-kind load schemas (09-UNIFIED-PROGRAM §6.9, backlog item D4): parseTrace
// skips, and counts by reason, any line whose payload does not match its kind's
// schema, nested shapes and field types included.
import { describe, expect, it } from "bun:test"
import { checkTraceEvent, isTraceEvent, parseTrace, type TraceEvent } from "../src/index.js"

const b = (seq: number) => ({ runId: "r1", timestamp: 1_000 + seq, iter: 0, seq })
const rationale = { why: "because", refs: ["obs:1"], alternatives: [{ option: "a", rejectedBecause: "b" }], confidence: 0.5 }

// One well-formed event per kind. The mapped type makes a kind added to the
// union without a fixture here a compile error.
const WELL_FORMED: { readonly [K in TraceEvent["kind"]]: TraceEvent & { readonly kind: K } } = {
  "run-started": { ...b(0), kind: "run-started", task: "t", model: "m", provider: "ollama", config: {}, seed: 1, taskTruncated: false, origin: "user" },
  "run-completed": {
    ...b(1), kind: "run-completed", status: "success", output: "ok", totalTokens: 10, totalCostUsd: 0, costComplete: true, durationMs: 5,
    signals: { opened: 0, rendered: 0, remediated: 0, ignored: 0, contradicted: 0, ambiguous: 0, unobserved: 0 },
    outcome: {
      status: "completed", terminatedBy: "end_turn", provenance: "model-final", verdict: { accepted: true, summary: "s" },
      answerSatisfied: true, success: true, authority: "model-final",
      deliverable: { outcome: "pass", reason: "verified", accepted: true }, verifierVerdict: { verified: true, failedChecks: [] },
    },
  },
  "run-aborted": { ...b(2), kind: "run-aborted", causeClass: "interrupt", reason: "timeout", error: "e", durationMs: 3 },
  "run-paused": { ...b(3), kind: "run-paused", gate: "approval", toolName: "x", iteration: 1, durationMs: 2 },
  "run-cost-finalized": { ...b(4), kind: "run-cost-finalized", totalCostUsd: 0.1, costComplete: false },
  "phase-enter": { ...b(5), kind: "phase-enter", phase: "think" },
  "phase-exit": { ...b(6), kind: "phase-exit", phase: "think", durationMs: 4 },
  "iteration-enter": { ...b(7), kind: "iteration-enter" },
  "iteration-exit": { ...b(8), kind: "iteration-exit", strategy: "reactive", maxIterations: 8, toolsThisStep: ["web-search"] },
  "structured-output-reported": {
    ...b(9), kind: "structured-output-reported", strategy: "plan-execute-reflect",
    report: {
      outcome: "failure", layer: null, native: "failed", attempts: 2, promptAttempts: 1, repairs: ["trailing-commas"], coerced: false,
      budgetEscalated: false, fieldErrors: [{ path: "/a", message: "m" }], failure: { kind: "schema-mismatch", message: "m" },
    },
  },
  "entropy-scored": {
    ...b(10), kind: "entropy-scored", composite: 0.4,
    sources: { token: null, structural: 0.1, semantic: null, behavioral: 0.2, contextPressure: 0.3 },
    sourcesPresent: 2, confidence: "low", trajectoryShape: "flat", modelTier: "local",
  },
  "decision-evaluated": { ...b(11), kind: "decision-evaluated", decisionType: "switch", confidence: 0.7, reason: "r", rationale },
  "intervention-dispatched": {
    ...b(12), kind: "intervention-dispatched", decisionType: "d", patchKind: "p",
    cost: { tokensEstimated: 1, latencyMsEstimated: 2 }, telemetry: { a: 1 },
  },
  "intervention-suppressed": { ...b(13), kind: "intervention-suppressed", decisionType: "d", reason: "over-budget" },
  "state-patch-applied": { ...b(14), kind: "state-patch-applied", patchKind: "p", diff: { x: 1 } },
  "tool-call-start": { ...b(15), kind: "tool-call-start", toolName: "web-search", args: { q: "x" }, rationale, llmCallId: "c1" },
  "tool-call-end": { ...b(16), kind: "tool-call-end", toolName: "web-search", result: ["r"], ok: true, durationMs: 9, resultTruncated: false },
  "message-appended": { ...b(17), kind: "message-appended", role: "assistant", tokenCount: 3 },
  "strategy-switched": { ...b(18), kind: "strategy-switched", from: "reactive", to: "plan-execute-reflect", reason: "r" },
  "kernel-state-snapshot": {
    ...b(19), kind: "kernel-state-snapshot", status: "thinking", toolsUsed: [], scratchpadKeys: ["k"], stepsCount: 1,
    stepsByType: { thought: 1 }, outputPreview: null, outputLen: 0, messagesCount: 2, tokens: 5, cost: 0, llmCalls: 1,
    terminatedBy: undefined, pendingGuidance: undefined,
  },
  "verifier-verdict": {
    ...b(20), kind: "verifier-verdict", action: "final-answer", terminal: true, source: "runtime", verified: false, severity: "warn",
    summary: "s", checks: [{ name: "c", passed: false, reason: "r", severity: "warn" }],
  },
  "guard-fired": { ...b(21), kind: "guard-fired", guard: "g", outcome: "redirect", reason: "r", metadata: { m: true } },
  "llm-exchange": {
    ...b(22), kind: "llm-exchange", provider: "ollama", model: "m", requestKind: "complete", systemPrompt: "sys",
    messages: [{ role: "user", content: "hi", parts: [{ type: "image", media_type: "image/png", bytes: 3, sha256: "ab" }] }],
    toolSchemaNames: ["web-search"], purpose: "think", callId: "c1", contextWindow: { tokens: 8192, source: "provider" },
    toolSchemas: { hash: "h", tools: [{ name: "web-search", wireChars: 100, tokens: 25, tokenSource: "estimate" }], bodies: [{ name: "web-search", schema: {} }] },
    context: { sections: [{ section: "task", chars: 10, tokens: 3, tokenSource: "estimate" }], changes: [{ change: "dropped", section: "history" }] },
    toolSurfaceChange: { trigger: "discover-tools", added: ["web-search"] },
    response: {
      content: "", toolCalls: [{ name: "web-search", arguments: { q: "x" } }], stopReason: "tool_use", tokensIn: 10, tokensOut: 2,
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      error: { class: "Timeout", message: "m" }, attempts: [{ attempt: 0, parsed: true }], timings: { loadMs: 1, totalMs: 5 },
    },
  },
  "content-part-degraded": { ...b(23), kind: "content-part-degraded", part: { type: "audio", media_type: "audio/wav" }, role: "user", reason: "r" },
  "harness-signal-injected": {
    ...b(24), kind: "harness-signal-injected", signalKind: "nudge", origin: "think.ts:1", contentPreview: "p", contentLen: 1,
    signalId: "sig-0-1", targetTool: "web-search", targetPolicy: "required-tool",
  },
  "signal-rendered": { ...b(25), kind: "signal-rendered", signalId: "sig-0-1", renderedInIter: 1, renderedSection: "guidance" },
  "signal-effect": { ...b(26), kind: "signal-effect", signalId: "sig-0-1", response: "remediated", observedTool: "web-search" },
  "assumption-recorded": { ...b(27), kind: "assumption-recorded", assumption: "USD", rationale },
  "curator-decision": { ...b(28), kind: "curator-decision", action: "dropped", targetRef: "obs:1", rationale: { why: "old" } },
  "tool-surface-resolved": {
    ...b(29), kind: "tool-surface-resolved", visible: ["a"], callable: ["a"], reasons: [{ tool: "a", reason: "required" }],
    allocation: { mode: "auto", entries: [{ tool: "a", presentation: "full", reason: "pinned", tokens: 10 }], spent: 10, overrun: 0 },
  },
  "contract-compiled": {
    ...b(30), kind: "contract-compiled",
    requirements: [{ id: "q1", kind: "tool", provenance: { source: "task-text", span: { start: 0, end: 4 } } }],
    deliverables: [{ id: "d1", kind: "answer" }], horizon: "short", currentTurn: { offset: 0, historyStripped: true },
  },
  assessment: {
    ...b(31), kind: "assessment", phase: "gather", band: "on-pace", evidenceDelta: 1, requirementsSatisfied: 1,
    requirementsOutstanding: 0, deliverablesProduced: 0, deliverablesMissing: 1, burnRatio: 0.2,
  },
  "projection-rendered": {
    ...b(32), kind: "projection-rendered", sections: ["task"], refs: ["r"], droppedRefs: [], chars: 100, window: 8192, tier: "local",
    compressions: [{ tool: "a", rawChars: 10, shownChars: 5, budget: 5 }],
  },
  "control-resolution": { ...b(33), kind: "control-resolution", action: "act", reason: "r", proposals: [{ source: "s", action: "act" }] },
  "ledger-entry": { ...b(34), kind: "ledger-entry", entries: [{ seq: 0, kind: "tool-invocation" }] },
  "checklist-inferred": {
    ...b(35), kind: "checklist-inferred", itemId: "i", groupKey: "root", evidence: { seq: 0, kind: "tool-result", detail: "d" },
  },
  "environment-updated": { ...b(36), kind: "environment-updated", changes: [{ kind: "cwd", summary: "s" }] },
  "eval-graded": {
    ...b(37), kind: "eval-graded", score: 1, passed: true, threshold: 1, checks: [{ name: "c", passed: true }],
    grader: "regex", taskId: "t1", source: "bench",
  },
  "bot-home-fact": {
    ...b(38), kind: "bot-home-fact", agentId: "bot-1", action: "compiled", schemaVersion: 1, reason: "ok", metadata: { k: "v" },
  },
  "work-item-fact": {
    ...b(39), kind: "work-item-fact", agentId: "bot-1", workItemId: "wi-1", action: "transitioned",
    fromStatus: "planned", toStatus: "waiting", version: 2, actor: "bot-1", reason: "awaiting", metadata: { k: "v" },
  },
  "wakeup-boundary-fact": {
    ...b(40), kind: "wakeup-boundary-fact", agentId: "bot-1", messageId: "m1", senderId: "u1", wakeupKind: "direct",
    outcome: "started", hopCount: 1, trust: "trusted", origin: "gateway", reason: "ok", field: "f", metadata: { k: "v" },
  },
  "decision-gate-fact": {
    ...b(41), kind: "decision-gate-fact", agentId: "bot-1", gateId: "g1", workItemId: "wi-1", gateKind: "approval",
    action: "answered", decision: "approved", decidedBy: "u1", reason: "ok", metadata: { k: "v" },
  },
  "wait-service-fact": {
    ...b(42), kind: "wait-service-fact", agentId: "bot-1", waitId: "w1", dedupKey: "dk", eventName: "ci.ok",
    workItemId: "wi-1", action: "registered", deadlineAt: 1000, wakeupId: "wu1", reason: "ok", metadata: { k: "v" },
  },
}

const jsonl = (events: readonly unknown[]): string => events.map((e) => JSON.stringify(e)).join("\n")

describe("per-kind trace schemas at load", () => {
  for (const [kind, event] of Object.entries(WELL_FORMED)) {
    it(`a well-formed ${kind} event passes`, () => {
      // Round-trip through JSON: that is the shape the loader sees.
      const check = checkTraceEvent(JSON.parse(JSON.stringify(event)))
      expect(check).toEqual({ ok: true, event: JSON.parse(JSON.stringify(event)) })
    })
  }

  it("parseTrace loads every well-formed fixture and skips nothing", () => {
    const trace = parseTrace(jsonl(Object.values(WELL_FORMED)))
    expect(trace.events.length).toBe(Object.keys(WELL_FORMED).length)
    expect(trace.skipped).toEqual({})
  })

  it("a malformed nested payload is rejected, counted by kind, and named by path", () => {
    const good = WELL_FORMED["llm-exchange"]
    // Every required top-level field is present; only a nested field has the wrong type.
    const badToolCall = { ...good, seq: 100, response: { ...good.response, toolCalls: [{ name: 42 }] } }
    const badVerdict = {
      ...WELL_FORMED["run-completed"],
      seq: 101,
      outcome: { ...WELL_FORMED["run-completed"].outcome, verdict: { accepted: "yes", summary: "s" } },
    }
    const badSource = { ...WELL_FORMED["entropy-scored"], seq: 102, sources: { ...WELL_FORMED["entropy-scored"].sources, token: "high" } }

    const check = checkTraceEvent(badToolCall)
    expect(check.ok).toBe(false)
    if (!check.ok) {
      expect(check.reason).toBe("schema:llm-exchange")
      expect(check.detail).toContain("response.toolCalls.0.name")
    }
    expect(isTraceEvent(badVerdict)).toBe(false)

    const trace = parseTrace(jsonl([WELL_FORMED["run-started"], badToolCall, badVerdict, badSource, good]))
    expect(trace.events.map((e) => e.seq)).toEqual([0, 22])
    expect(trace.skipped).toEqual({ "schema:llm-exchange": 1, "schema:run-completed": 1, "schema:entropy-scored": 1 })
  })

  it("a wrong top-level field type or an unknown enum member is rejected", () => {
    expect(isTraceEvent({ ...WELL_FORMED["run-completed"], totalTokens: "10" })).toBe(false)
    expect(isTraceEvent({ ...WELL_FORMED["message-appended"], role: "narrator" })).toBe(false)
    expect(isTraceEvent({ ...WELL_FORMED["run-started"], config: "fast" })).toBe(false)
  })

  it("counts every other skip reason", () => {
    const trace = parseTrace(
      [
        JSON.stringify(WELL_FORMED["run-started"]),
        "{not json",
        JSON.stringify([1, 2]),
        JSON.stringify({ ...b(50), kind: "no-such-kind" }),
        JSON.stringify(WELL_FORMED["run-started"]),
        "   ",
      ].join("\n"),
    )
    expect(trace.events.length).toBe(1)
    expect(trace.skipped).toEqual({ "invalid-json": 1, "not-an-event": 1, "unknown-kind": 1, "duplicate-seq": 1 })
  })

  it("an unknown extra field does not reject the line (a newer writer's additive field)", () => {
    expect(isTraceEvent({ ...WELL_FORMED["guard-fired"], someFutureField: { x: 1 } })).toBe(true)
  })

  it("a required-but-undefined field that JSON dropped still loads", () => {
    const snapshot: Record<string, unknown> = { ...WELL_FORMED["kernel-state-snapshot"] }
    delete snapshot.terminatedBy
    delete snapshot.pendingGuidance
    expect(isTraceEvent(snapshot)).toBe(true)
  })
})

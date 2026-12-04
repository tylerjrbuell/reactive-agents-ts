// Run: bun test packages/trace/tests/verdict-severity.test.ts --timeout 15000
//
// A verifier verdict with `verified:false` and severity `warn` is "verified with
// warnings, never gated" (core e30f82f4c). Live Cortex chat run: a runtime-boundary
// verdict was published verified:false for the advisory check
// `output-not-fabricated-listed-entities` while the run was success:true, and every
// reader counted it a failure (the same check gave 3 real-corpus false positives,
// 2026-11-03). Old traces carry no severity and must read as before.
import { describe, it, expect } from "bun:test";
import { resolve } from "node:path";
import type { AgentEvent } from "@reactive-agents/core";
import { analyzeCause, attributeFailure, loadTrace, parseTrace, traceStats, verdictRejected, verdictWarned, checkFailed } from "../src/index.js";
import type { Trace, TraceEvent, VerifierVerdictEvent } from "../src/index.js";
import { toTraceEvent } from "../src/normalize.js";
import { mk } from "./fixtures/mk-event.js";

const FAB = "output-not-fabricated-measurement";
const load = (name: string): Promise<Trace> => loadTrace(resolve(import.meta.dir, "fixtures", name));

/** Rewrite the fixture's failing kernel verdict, as a producer that stamps severity would write it. */
const withSeverity = (t: Trace, severity: "warn" | "reject" | undefined): Trace => {
  const lines = t.events.map((e) => {
    if (e.kind !== "verifier-verdict" || e.verified || e.source === "runtime") return JSON.stringify(e);
    const checks = e.checks.map((c) => (c.passed ? c : { ...c, ...(severity ? { severity } : {}) }));
    return JSON.stringify({ ...e, ...(severity ? { severity } : {}), checks });
  });
  return parseTrace(lines.join("\n"));
};

describe("verdict severity predicates", () => {
  it("falls back to verified / passed when severity is absent", () => {
    expect(verdictRejected({ verified: false })).toBe(true);
    expect(verdictWarned({ verified: false })).toBe(false);
    expect(checkFailed({ passed: false })).toBe(true);
  });
  it("warn is advisory, reject is a refusal", () => {
    expect(verdictRejected({ verified: false, severity: "warn" })).toBe(false);
    expect(verdictWarned({ verified: false, severity: "warn" })).toBe(true);
    expect(verdictRejected({ verified: false, severity: "reject" })).toBe(true);
    expect(checkFailed({ passed: false, severity: "warn" })).toBe(false);
    expect(verdictRejected({ verified: true })).toBe(false);
  });
});

describe("normalize carries verdict severity", () => {
  type Verdict = Extract<AgentEvent, { readonly _tag: "VerifierVerdictEmitted" }>;
  const raw = (extra: Partial<Verdict>): AgentEvent => ({
    _tag: "VerifierVerdictEmitted", taskId: "t1", iteration: 1, timestamp: 1, action: "final-answer", terminal: true,
    verified: false, summary: "s", checks: [{ name: "output-not-fabricated-listed-entities", passed: false, severity: "warn" }],
    ...extra,
  });

  it("round-trips severity and per-check severity", () => {
    const ev = toTraceEvent(raw({ severity: "warn", source: "runtime" }), 0) as VerifierVerdictEvent;
    expect(ev.kind).toBe("verifier-verdict");
    expect(ev.severity).toBe("warn");
    expect(ev.checks[0]?.severity).toBe("warn");
  });
  it("leaves severity absent when the producer predates it", () => {
    const ev = toTraceEvent(raw({ checks: [{ name: "x", passed: false }] }), 0) as VerifierVerdictEvent;
    expect(ev.severity).toBeUndefined();
    expect("severity" in ev).toBe(false);
  });
});

describe("cause + attribution on the real fabrication-veto trace (cortex-fabrication-veto-end-turn)", () => {
  it("unchanged for an old trace (no severity)", async () => {
    const t = await load("cortex-fabrication-veto-end-turn.jsonl");
    expect(analyzeCause(t).evidence[0]?.detail).toContain(FAB);
    expect(attributeFailure(t)).toMatchObject({ verdict: "model", reason: "model:fabrication-vetoed" });
  });

  it("unchanged for a reject-severity verdict", async () => {
    const t = withSeverity(await load("cortex-fabrication-veto-end-turn.jsonl"), "reject");
    expect(analyzeCause(t)).toMatchObject({ cause: "verifier-reject" });
    expect(analyzeCause(t).evidence[0]?.detail).toContain(FAB);
    expect(attributeFailure(t).reason).toBe("model:fabrication-vetoed");
  });

  it("a warn-only verdict is no fabrication veto and no failing check", async () => {
    const t = withSeverity(await load("cortex-fabrication-veto-end-turn.jsonl"), "warn");
    expect(attributeFailure(t).reason).not.toBe("model:fabrication-vetoed");
    // The gate's own block reason may still quote the check; the advisory check is not listed as failing.
    expect(analyzeCause(t).evidence.map((e) => e.detail).join("\n")).not.toContain("failing checks:");
    expect(analyzeCause(await load("cortex-fabrication-veto-end-turn.jsonl")).evidence.map((e) => e.detail).join("\n")).toContain("failing checks:");
  });

  it("a warn-only verdict counts as verified-with-warnings, not a rejection, in trace stats", async () => {
    const warn = traceStats(withSeverity(await load("cortex-fabrication-veto-end-turn.jsonl"), "warn"));
    const old = traceStats(await load("cortex-fabrication-veto-end-turn.jsonl"));
    expect(warn.verifierRejections).toBe(old.verifierRejections - 1);
    expect(warn.verifierVerdicts).toBe(old.verifierVerdicts);
  });
});

describe("a successful run with a warn-only runtime verdict", () => {
  const at = (iter: number, seq: number) => ({ runId: "r1", iter, seq, timestamp: 1000 + seq });
  const events = (severity?: "warn"): TraceEvent[] => [
    mk({ ...at(-1, 0), kind: "run-started", task: "list the tools", model: "m", provider: "ollama", config: {} }),
    mk({
      ...at(1, 1), kind: "verifier-verdict", action: "final-answer", terminal: true, source: "runtime", verified: false,
      ...(severity ? { severity } : {}), summary: "advisory",
      checks: [{ name: "output-not-fabricated-listed-entities", passed: false, ...(severity ? { severity } : {}) }],
    }),
    mk({
      ...at(-1, 2), kind: "run-completed", status: "success", terminatedBy: "end_turn", totalTokens: 1, totalCostUsd: 0, durationMs: 1,
      outcome: { status: "completed", success: true, terminatedBy: "end_turn", provenance: "model-final", verdict: null, answerSatisfied: null },
    }),
    mk({ ...at(-1, 3), kind: "eval-graded", score: 1, passed: true, threshold: 1, checks: [{ name: "ok", passed: true }], grader: "verifiable", taskId: "t1" }),
  ];

  it("warn-only: no verifier rejection cited", () => {
    const t: Trace = { runId: "r1", events: events("warn") };
    const text = JSON.stringify(analyzeCause(t).evidence) + JSON.stringify(attributeFailure(t).evidence);
    expect(text).not.toContain("output-not-fabricated-listed-entities");
    expect(analyzeCause(t).cause).not.toBe("verifier-reject");
  });
  it("old trace (no severity) keeps today's reading", () => {
    const t: Trace = { runId: "r1", events: events() };
    expect(attributeFailure(t).verdict).toBe("not-failed");
  });
});

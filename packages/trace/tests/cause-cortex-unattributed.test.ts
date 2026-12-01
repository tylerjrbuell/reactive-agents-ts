// Run: bun test packages/trace/tests/cause-cortex-unattributed.test.ts --timeout 15000
//
// Cortex trace scan 2026-12-01: 86 of 423 failed cortex-chat runs read
// `unattributed` (wiki/Research/Harness-Reports/2026-12-01-cortex-unattributed-reduction.md).
// Each fixture is a scrubbed extract of one of those runs (bookkeeping events
// dropped, text clipped); the source run id is in each describe.

import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import { analyzeCause, attributeFailure, causeDescription, loadTrace, parseTrace, runSegments } from "../src/index.js";
import type { Trace } from "../src/index.js";

const FIX = join(import.meta.dir, "fixtures");
const load = (name: string): Promise<Trace> => loadTrace(join(FIX, name));
/** The trace with every event matching `drop` removed (red-on-cut). */
const without = (t: Trace, drop: (e: Trace["events"][number]) => boolean): Trace =>
  parseTrace(t.events.filter((e) => !drop(e)).map((e) => JSON.stringify(e)).join("\n"));
const isGuard = (name: string, reason?: string) => (e: Trace["events"][number]): boolean =>
  e.kind === "guard-fired" && e.guard === name && (reason === undefined || e.reason === reason);

describe("a run paused at an approval or input gate is not a failure (41 of the 47 incomplete-trace runs)", () => {
  it("01M7MW3Q3T run 1/2: paused/awaiting-approval, decisive, attributed not-failed", async () => {
    const [first] = runSegments(await load("cortex-paused-awaiting-approval.jsonl"));
    const c = analyzeCause(first!);
    expect(c).toMatchObject({ cause: "paused", subCause: "awaiting-approval", confidence: "decisive" });
    expect(c.evidence[0]?.eventKind).toBe("guard-fired");
    expect(causeDescription(c.cause, c.subCause)).toContain("paused");
    const a = attributeFailure(first!);
    expect(a).toMatchObject({ verdict: "not-failed", reason: "not-failed" });
  });

  it("01M7S2F7RV: a run left waiting for user input is paused/awaiting-interaction", async () => {
    const t = await load("cortex-paused-awaiting-interaction.jsonl");
    expect(analyzeCause(t)).toMatchObject({ cause: "paused", subCause: "awaiting-interaction" });
    expect(attributeFailure(t).verdict).toBe("not-failed");
  });

  it("red-on-cut: without the pause terminal_decision the segment is incomplete-trace again", async () => {
    const [first] = runSegments(await load("cortex-paused-awaiting-approval.jsonl"));
    const cut = without(first!, isGuard("terminal_decision"));
    expect(analyzeCause(cut).cause).toBe("incomplete-trace");
    expect(attributeFailure(cut).verdict).toBe("unattributed");
  });
});

describe("a completed run the user stopped is user-stop (10 unexplained runs)", () => {
  it("01M7R7QJTA: terminatedBy=stop_requested + user-stop override -> user-stop/stop-requested -> environment:run-aborted", async () => {
    const t = await load("cortex-user-stop-completed.jsonl");
    expect(analyzeCause(t)).toMatchObject({ cause: "user-stop", subCause: "stop-requested", confidence: "decisive" });
    expect(attributeFailure(t)).toMatchObject({ verdict: "environment", reason: "environment:run-aborted", cause: "user-stop/stop-requested" });
  });

  it("red-on-cut: with neither the stop terminatedBy nor the user-stop override it is unexplained", async () => {
    const t = await load("cortex-user-stop-completed.jsonl");
    const raw = t.events.map((e) => JSON.stringify(e).replaceAll("stop_requested", "end_turn"));
    const cut = without(parseTrace(raw.join("\n")), isGuard("terminal_status_override", "user-stop"));
    expect(analyzeCause(cut).cause).toBe("unexplained");
  });
});

describe("plan posture: the give-up gate failed a plan-mode run (4 unexplained runs)", () => {
  it("01M7JFQWNG: plan posture + give-up-gate abstention -> plan-posture-veto/give-up-gate -> harness", async () => {
    const t = await load("cortex-plan-posture-give-up.jsonl");
    expect(analyzeCause(t)).toMatchObject({ cause: "plan-posture-veto", subCause: "give-up-gate", confidence: "decisive" });
    expect(attributeFailure(t)).toMatchObject({ verdict: "harness", reason: "harness:plan-posture-veto" });
  });

  it("red-on-cut: without the posture-applied guard it is unexplained", async () => {
    const cut = without(await load("cortex-plan-posture-give-up.jsonl"), isGuard("posture-applied"));
    expect(analyzeCause(cut).cause).toBe("unexplained");
  });
});

describe("an abstention after the command policy refused the needed call (8 unexplained runs)", () => {
  it("01M6QHQ6CH: every real call refused by the shell allowlist, then abstained -> tool-failure/policy-denied -> environment", async () => {
    const t = await load("cortex-policy-denied-abstain.jsonl");
    const c = analyzeCause(t);
    expect(c).toMatchObject({ cause: "tool-failure", subCause: "policy-denied", confidence: "probable" });
    expect(c.evidence[0]?.detail).toContain("not in the allowed commands list");
    expect(attributeFailure(t)).toMatchObject({ verdict: "environment", reason: "environment:tool-failure" });
  });

  it("red-on-cut: the same abstention after an ordinary tool error is not policy-denied", async () => {
    const t = await load("cortex-policy-denied-abstain.jsonl");
    const raw = t.events.map((e) => JSON.stringify(e).replaceAll("is not in the allowed commands list", "exited with status 1"));
    expect(analyzeCause(parseTrace(raw.join("\n"))).cause).toBe("unexplained");
  });
});

describe("a harness stop whose handoff synthesis the verifier then vetoed (7 verifier-reject runs)", () => {
  it("01M73FTG2J: low_delta_guard ended a run with tool work -> stall-after-work -> harness", async () => {
    const t = await load("cortex-low-delta-handoff.jsonl");
    const c = analyzeCause(t);
    expect(c.cause).toBe("stall-after-work");
    expect(c.evidence[0]?.detail).toContain("low_delta_guard");
    expect(attributeFailure(t)).toMatchObject({ verdict: "harness", reason: "harness:stall-after-work" });
  });

  it("01M6MQ5PV6: dispatcher_early_stop at iteration 9/10 handed off -> budget-cap, not verifier-reject", async () => {
    const t = await load("cortex-early-stop-handoff-veto.jsonl");
    const c = analyzeCause(t);
    expect(c.cause).toBe("budget-cap");
    expect(attributeFailure(t)).toMatchObject({ verdict: "environment", reason: "environment:budget-cap" });
  });

  it("red-on-cut: without the exit-gate handoff the block is a verifier reject again", async () => {
    const t = await load("cortex-early-stop-handoff-veto.jsonl");
    const cut = without(t, (e) => e.kind === "guard-fired" && e.guard === "exit_gate");
    expect(analyzeCause(cut).cause).toBe("verifier-reject");
  });
});

// After 229896252 the exit gate still records `gateDecision: handoff` (with
// handoffSynthesis:false), so a handoff on an earlier turn co-occurs with a
// block on the model's own answer. Only a veto of harness-authored text
// (output-is-model-authored / handoff-synthesis) belongs to the stop.
describe("a fabrication veto on the model's own answer is not hidden behind an earlier handoff", () => {
  it("01M7RW1F72: earlier turns handed off, the model's answer then blocked on output-not-fabricated-measurement -> verifier-reject", async () => {
    const t = await load("cortex-fabrication-veto-after-handoff-turn.jsonl");
    const c = analyzeCause(t);
    expect(c).toMatchObject({ cause: "verifier-reject", subCause: "tool-evidence-present" });
    expect(c.evidence[0]?.detail).toContain("output-not-fabricated-measurement");
    expect(attributeFailure(t)).toMatchObject({ verdict: "model", reason: "model:fabrication-vetoed" });
  });

  it("01M7T88PN6: max_iterations handoff on turn 1, end_turn answer blocked on fabrication -> verifier-reject", async () => {
    const t = await load("cortex-fabrication-veto-end-turn.jsonl");
    const c = analyzeCause(t);
    expect(c).toMatchObject({ cause: "verifier-reject", subCause: "tool-evidence-present" });
    expect(c.evidence[0]?.detail).toContain("output-not-fabricated-measurement");
    expect(attributeFailure(t)).toMatchObject({ verdict: "model", reason: "model:fabrication-vetoed" });
  });

  it("control: the same handoff veto blocked as output-is-model-authored still reads budget-cap", async () => {
    const t = await load("cortex-early-stop-handoff-veto.jsonl");
    const raw = t.events.map((e) => JSON.stringify(e).replaceAll("\"reason\":\"handoff-synthesis\"", "\"reason\":\"output-is-model-authored: output was assembled by harness fallback\""));
    expect(analyzeCause(parseTrace(raw.join("\n"))).cause).toBe("budget-cap");
  });
});

describe("a tolerated partial is not a healthy run (4 cause=none runs attribution counts as failed)", () => {
  it("01M7SZJ920: status=success with outcome.success=false, tolerated -> success-with-warning/tolerated-partial", async () => {
    const t = await load("cortex-tolerated-partial.jsonl");
    const c = analyzeCause(t);
    expect(c).toMatchObject({ cause: "success-with-warning", subCause: "tolerated-partial" });
    // Still no owner: the trace does not record what left the work partial.
    expect(attributeFailure(t).verdict).toBe("unattributed");
  });
});

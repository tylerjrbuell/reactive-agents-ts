// Run: bun test packages/trace/tests/cause-plan-posture-exit-gate.test.ts --timeout 15000
//
// Small-model regression report 2026-12-02
// (wiki/Research/Harness-Reports/2026-12-02-small-model-regression.md, gap G2): a
// plan-posture Cortex chat turn presented its plan, the exit gate refused it for a
// requested write the posture withholds, and the run failed. The attributor read it
// as model:never-engaged. Fixture: scrubbed extract of run 01M8T6GANA0887SK0HPRJA1N1N
// (gemma4:e4b; bookkeeping events and tool surfaces dropped, text clipped).

import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import { analyzeCause, attributeFailure, causeDescription, loadTrace, parseTrace } from "../src/index.js";
import type { Trace } from "../src/index.js";

const FIX = join(import.meta.dir, "fixtures", "cortex-plan-posture-exit-gate.jsonl");
// G7 (same report, "After fixes"): probe run fix__plan-mcp-auto__gemma4_e4b__3 at
// 1177aa510. Plan posture; the exit gate denied only "write the final answer" (the
// requested write was already advisory); the G2 rule mislabelled it a posture veto.
const ANSWER_ONLY = join(import.meta.dir, "fixtures", "plan-posture-answer-missing-denial.jsonl");
const without = (t: Trace, drop: (e: Trace["events"][number]) => boolean): Trace =>
  parseTrace(t.events.filter((e) => !drop(e)).map((e) => JSON.stringify(e)).join("\n"));
type Ev = Trace["events"][number];
/** The trace with every event passed through `edit` (red-on-cut by mutation). */
const mapped = (t: Trace, edit: (e: Ev) => Ev): Trace =>
  parseTrace(t.events.map((e) => JSON.stringify(edit(e))).join("\n"));
const isExitGate = (e: Ev): boolean => e.kind === "guard-fired" && e.guard === "exit_gate";
const withOutstanding = (e: Ev, outstanding: readonly string[]): Ev =>
  e.kind === "guard-fired" ? { ...e, metadata: { ...(e.metadata ?? {}), outstanding: [...outstanding] } } : e;

describe("plan posture: the exit gate refused the plan for a withheld write", () => {
  it("01M8T6GANA: posture-applied + exit-gate denial + gate-verdict override -> plan-posture-veto/exit-gate -> harness", async () => {
    const t = await loadTrace(FIX);
    const c = analyzeCause(t);
    expect(c).toMatchObject({ cause: "plan-posture-veto", subCause: "exit-gate" });
    expect(c.evidence.some((e) => e.detail.includes("exit gate denied"))).toBe(true);
    expect(causeDescription(c.cause, c.subCause)).toContain("exit gate refused the plan");
    expect(attributeFailure(t)).toMatchObject({ verdict: "harness", reason: "harness:plan-posture-veto" });
  });

  it("red-on-cut: without the exit-gate denials it is not a plan-posture veto", async () => {
    const t = await loadTrace(FIX);
    const cut = without(t, (e) => e.kind === "guard-fired" && e.guard === "exit_gate");
    expect(analyzeCause(cut).cause).not.toBe("plan-posture-veto");
  });

  it("red-on-cut: without the posture-applied guard it is not a plan-posture veto", async () => {
    const t = await loadTrace(FIX);
    const cut = without(t, (e) => e.kind === "guard-fired" && e.guard === "posture-applied");
    expect(analyzeCause(cut).cause).not.toBe("plan-posture-veto");
  });

  it("red-on-cut: when the denial names no withheld tool it is not a plan-posture veto", async () => {
    const t = await loadTrace(FIX);
    const cut = mapped(t, (e) => (isExitGate(e) ? withOutstanding(e, ["write the final answer to the task (no answer has been written yet)"]) : e));
    expect(analyzeCause(cut).cause).not.toBe("plan-posture-veto");
  });

  it("red-on-cut: without the posture's recorded allow-list nothing is guessed", async () => {
    const t = await loadTrace(FIX);
    const cut = mapped(t, (e) => {
      if (e.kind !== "guard-fired" || e.guard !== "posture-applied") return e;
      const { allowedTools: _dropped, ...rest } = e.metadata ?? {};
      return { ...e, metadata: rest };
    });
    expect(analyzeCause(cut).cause).not.toBe("plan-posture-veto");
  });
});

describe("plan posture: an exit-gate denial only for a missing answer is not a posture veto (G7)", () => {
  it("fix__plan-mcp-auto__gemma4_e4b__3: outstanding is only 'write the final answer' -> not plan-posture-veto", async () => {
    const t = await loadTrace(ANSWER_ONLY);
    expect(analyzeCause(t).cause).not.toBe("plan-posture-veto");
    expect(attributeFailure(t).reason).not.toBe("harness:plan-posture-veto");
  });

  it("red-on-cut: the same run with the withheld write outstanding reads plan-posture-veto/exit-gate", async () => {
    const t = await loadTrace(ANSWER_ONLY);
    const write =
      'make the requested change ("create a notion page with the markdown report") with `notion/notion-create-pages`: it has not succeeded yet';
    const cut = mapped(t, (e) => (isExitGate(e) ? withOutstanding(e, [write]) : e));
    expect(analyzeCause(cut)).toMatchObject({ cause: "plan-posture-veto", subCause: "exit-gate" });
  });
});

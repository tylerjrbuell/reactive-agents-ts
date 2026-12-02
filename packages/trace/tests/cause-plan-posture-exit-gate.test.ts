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
const without = (t: Trace, drop: (e: Trace["events"][number]) => boolean): Trace =>
  parseTrace(t.events.filter((e) => !drop(e)).map((e) => JSON.stringify(e)).join("\n"));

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
});

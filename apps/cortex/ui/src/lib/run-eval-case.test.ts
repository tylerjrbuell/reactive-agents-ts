import { describe, expect, it } from "bun:test";
import { evalCaseAction } from "./run-eval-case.js";

const started = (payload: Record<string, unknown>) => [{ type: "AgentStarted", payload }];

describe("evalCaseAction", () => {
  it("is off with a reason while the run has not finished", () => {
    const a = evalCaseAction({ settled: false, events: started({ task: "x" }), hasLaunch: true });
    expect(a.disabled).toBe(true);
    expect(a.reason).toContain("finished");
  });
  it("is on for a run with a launch snapshot", () => {
    expect(evalCaseAction({ settled: true, events: [], hasLaunch: true })).toEqual({ disabled: false, reason: "" });
  });
  it("is on for a run reported from outside Cortex when it recorded a task", () => {
    expect(evalCaseAction({ settled: true, events: started({ task: "Summarise this" }), hasLaunch: false }).disabled).toBe(false);
  });
  it("is off with a reason when there is no task input", () => {
    const a = evalCaseAction({ settled: true, events: started({ task: "  " }), hasLaunch: false });
    expect(a.disabled).toBe(true);
    expect(a.reason).toContain("no task");
    expect(evalCaseAction({ settled: true, events: [], hasLaunch: false }).disabled).toBe(true);
  });
  it("is off when the recorded task was clipped", () => {
    const a = evalCaseAction({ settled: true, events: started({ task: "abc", taskTruncated: true }), hasLaunch: false });
    expect(a.disabled).toBe(true);
    expect(a.reason).toContain("clipped");
  });
});

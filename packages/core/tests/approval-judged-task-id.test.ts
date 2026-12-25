// ApprovalJudged carries an optional `taskId` naming the run whose tool call was
// judged, so a consumer that files events per run can file this one too. It is
// optional because the approval judge can also run outside a run.
// Type-level pins: old producers still compile, the field is a string, and it
// survives a JSON round trip (the trace wire form).
import { describe, it, expect } from "bun:test";
import type { AgentEvent } from "../src/index.js";

type ApprovalJudgedEvent = Extract<AgentEvent, { _tag: "ApprovalJudged" }>;

const outsideRun: ApprovalJudgedEvent = {
  _tag: "ApprovalJudged",
  toolName: "file-write",
  effect: "write",
  tier: "system1",
  decision: "escalate-to-human",
  rationale: "The judge did not answer in time.",
  latencyMs: 5000,
};

describe("ApprovalJudged taskId", () => {
  it("an event without the field still type-checks (additive)", () => {
    expect(outsideRun.taskId).toBeUndefined();
  });

  it("names the run that asked and round-trips through JSON", () => {
    const inRun: ApprovalJudgedEvent = { ...outsideRun, taskId: "task-1" };
    const back = JSON.parse(JSON.stringify(inRun)) as ApprovalJudgedEvent;
    expect(back).toEqual(inRun);
    expect(back.taskId).toBe("task-1");
  });

  it("rejects a non-string taskId at the type level", () => {
    // @ts-expect-error taskId is a string run id
    const bad: ApprovalJudgedEvent = { ...outsideRun, taskId: 1 };
    expect<unknown>(bad.taskId).toBe(1);
  });
});

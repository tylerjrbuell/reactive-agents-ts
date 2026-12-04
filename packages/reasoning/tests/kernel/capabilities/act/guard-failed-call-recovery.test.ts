/**
 * repetitionGuard treats the call after a failure as recovery, not repetition.
 *
 * Cortex chat trace 01M915NT52QKY75G4QBCZRSRQK: `notion/notion-delete-pages`
 * failed at iteration 3 (page_ids=[uuid]) and 4 (page_ids=[url]); iterations 5
 * and 6 resent the iteration-4 arguments and the guard refused with "already
 * called 2 times ... Use final-answer if you already have what you need" even
 * though every call had failed. Failed calls no longer count toward the
 * ceiling or the no-yield streak; an identical resend is refused only after
 * FAILED_RESEND_LIMIT (2) failed identical sends, and the refusal quotes the
 * error.
 */
import { describe, it, expect } from "bun:test";
import type { ToolCallSpec } from "@reactive-agents/tools";
import { repetitionGuard } from "../../../../src/kernel/capabilities/act/guard.js";
import { makeStep } from "../../../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../../../src/kernel/utils/observation-helpers.js";
import { initialKernelState, type KernelState, type KernelInput } from "../../../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../../../src/types/index.js";
import { withEvidence } from "../../tool-evidence-fixture.js";

const TOOL = "notion/notion-delete-pages";
const UUID_ARGS = { page_ids: ["2a1b6d0e-1111-4222-8333-444455556666"] };
const URL_ARGS = { page_ids: ["https://www.notion.so/Page-2a1b6d0e111142228333444455556666"] };
const UUID_ERROR = "Invalid arguments: pageUrls must contain only Page URLs";
const URL_ERROR = "Invalid arguments: page_ids[0] should be a valid uuid";

let seq = 0;
function call(args: Record<string, unknown>): ToolCallSpec {
  seq += 1;
  return { id: `f${seq}`, name: TOOL, arguments: args };
}

function ran(tc: ToolCallSpec, result: string, success: boolean): ReasoningStep[] {
  return [
    makeStep("action", `${tc.name}(${JSON.stringify(tc.arguments)})`, { toolCall: tc }),
    makeStep("observation", result, {
      toolCallId: tc.id,
      observationResult: makeObservationResult(tc.name, success, result),
    }),
  ];
}

function stateOf(steps: ReasoningStep[]): KernelState {
  const base = initialKernelState({ maxIterations: 20, strategy: "react-kernel", kernelType: "react", taskId: "failed-recovery" });
  return withEvidence({ ...base, steps } as KernelState);
}

const input = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;
const FINAL_ANSWER_NUDGE = "final-answer if you already have what you need";

describe("repetitionGuard — failed calls are recovery, not repetition", () => {
  it("(a) two failures with different args, then a third different call, passes", () => {
    const steps = [...ran(call(UUID_ARGS), UUID_ERROR, false), ...ran(call(URL_ARGS), URL_ERROR, false)];
    const third = call({ page_ids: ["https://www.notion.so/other-page-aaaabbbbccccddddeeeeffff00001111"] });
    expect(repetitionGuard(third, stateOf(steps), input)).toEqual({ pass: true });
  });

  it("(a) a resend of the last failed args passes once (a failure is not a repeat)", () => {
    const steps = [...ran(call(UUID_ARGS), UUID_ERROR, false), ...ran(call(URL_ARGS), URL_ERROR, false)];
    expect(repetitionGuard(call(URL_ARGS), stateOf(steps), input)).toEqual({ pass: true });
  });

  it("(b) the 3rd identical failed send is refused, quoting the error and not pointing at final-answer", () => {
    const steps = [
      ...ran(call(UUID_ARGS), UUID_ERROR, false),
      ...ran(call(URL_ARGS), URL_ERROR, false),
      ...ran(call(URL_ARGS), URL_ERROR, false),
    ];
    const out = repetitionGuard(call(URL_ARGS), stateOf(steps), input);
    expect(out.pass).toBe(false);
    if (out.pass) return;
    expect(out.guard).toBe("repetition_guard");
    expect(out.observation).toMatch(/^⚠️ You have already called \S+ 2 times/);
    expect(out.observation).toContain(URL_ERROR);
    expect(out.observation).toContain("failed");
    expect(out.observation).toContain("change the arguments");
    expect(out.observation).not.toContain(FINAL_ANSWER_NUDGE);
    expect(out.detail?.failedResend).toBe(true);
  });

  it("(b) an identical call that succeeded once and failed twice is refused without claiming every one failed", () => {
    const steps = [
      ...ran(call(URL_ARGS), "deleted", true),
      ...ran(call(URL_ARGS), URL_ERROR, false),
      ...ran(call(URL_ARGS), URL_ERROR, false),
    ];
    const out = repetitionGuard(call(URL_ARGS), stateOf(steps), input);
    expect(out.pass).toBe(false);
    if (out.pass) return;
    expect(out.observation).toMatch(/^⚠️ You have already called \S+ 3 times with these exact arguments, and 2 of them failed\./);
    expect(out.observation).not.toContain("every one failed");
    expect(out.observation).toContain(URL_ERROR);
  });

  it("(b) the error excerpt is cut at ~200 characters", () => {
    const longError = `E${"x".repeat(500)}`;
    const steps = [1, 2].flatMap(() => ran(call(URL_ARGS), longError, false));
    const out = repetitionGuard(call(URL_ARGS), stateOf(steps), input);
    expect(out.pass).toBe(false);
    if (out.pass) return;
    expect(out.observation).toContain(`${longError.slice(0, 200)}…`);
    expect(out.observation).not.toContain(longError.slice(0, 201));
  });

  it("(c) successful repeats still count: the 3rd call of a tool that succeeded twice with the same result is refused", () => {
    const steps = [1, 2].flatMap(() => ran(call({ page_ids: ["same"] }), "deleted", true));
    const out = repetitionGuard(call({ page_ids: ["other"] }), stateOf(steps), input);
    expect(out.pass).toBe(false);
    if (out.pass) return;
    expect(out.observation).toContain("already called");
  });

  it("(d) trace 01M915NT52QKY75G4QBCZRSRQK iterations 3-6: 3-5 run, 6 is refused with the error and no final-answer nudge", () => {
    const steps: ReasoningStep[] = [];
    const attempts: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [UUID_ARGS, UUID_ERROR],
      [URL_ARGS, URL_ERROR],
      [URL_ARGS, URL_ERROR],
    ];
    for (const [args, error] of attempts) {
      const tc = call(args);
      expect(repetitionGuard(tc, stateOf(steps), input)).toEqual({ pass: true });
      steps.push(...ran(tc, error, false));
    }
    const out = repetitionGuard(call(URL_ARGS), stateOf(steps), input);
    expect(out.pass).toBe(false);
    if (out.pass) return;
    expect(out.observation).toContain(URL_ERROR);
    expect(out.observation).not.toContain(FINAL_ANSWER_NUDGE);
  });
});

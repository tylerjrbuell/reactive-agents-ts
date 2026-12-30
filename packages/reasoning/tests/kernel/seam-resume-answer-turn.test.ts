// Run: bun test packages/reasoning/tests/kernel/seam-resume-answer-turn.test.ts --timeout 20000
//
// Resume-epoch helpers (kernel/state/resume-epoch.ts). A checkpoint written by
// an earlier version can carry a spent cap's answer-turn reservation (a
// `max_iterations` deny-once with `answerTurnAt`); under a raised cap it must
// not count as the run's one exit denial or its one answer turn.
import { describe, expect, it } from "bun:test";
import { gateHistory, isSpentCapReservation } from "../../src/kernel/state/resume-epoch.js";
import { resetResumedStreaks } from "../../src/kernel/assessment/guard-adapters.js";
import { gateStep } from "../../src/kernel/loop/exit-gate.js";
import { makeKernelState } from "../../src/testing/kernel-fixtures.js";

const reservation = (answerTurnAt: number, iteration: number) =>
  gateStep(
    { proposedBy: "max_iterations", gateDecision: "deny-once", reason: "max_iterations", outstanding: ["write the final answer"], answerTurnAt },
    iteration,
  );

describe("resume-epoch helpers", () => {
  it("resetResumedStreaks: a resume restarts the low-delta streak; a fresh run keeps it", () => {
    const state = makeKernelState({ consecutiveLowDeltaCount: 3 });
    expect(resetResumedStreaks(state, {}).consecutiveLowDeltaCount).toBe(3);
    expect(resetResumedStreaks(state, { resumeState: state }).consecutiveLowDeltaCount).toBe(0);
    const zero = makeKernelState({ consecutiveLowDeltaCount: 0 });
    expect(resetResumedStreaks(zero, { resumeState: zero })).toBe(zero);
  });

  it("isSpentCapReservation: only a max_iterations reservation the current cap has outgrown", () => {
    // Reserved at llmCalls 2 / iteration 2 under cap 3: the last call there, not under cap 9.
    expect(isSpentCapReservation(reservation(2, 2), 3)).toBe(false);
    expect(isSpentCapReservation(reservation(2, 2), 9)).toBe(true);
    // Reserved via the iteration counter (iteration max-1): still current.
    expect(isSpentCapReservation(reservation(1, 8), 9)).toBe(false);
    // A guard's answer-turn denial is not a budget reservation.
    const guardDenial = gateStep(
      { proposedBy: "low_delta_guard", gateDecision: "deny-once", reason: "low_delta_guard", outstanding: ["x"], answerTurnAt: 2 },
      2,
    );
    expect(isSpentCapReservation(guardDenial, 9)).toBe(false);
  });

  it("gateHistory drops spent-cap reservations only, and returns steps by identity when there is none", () => {
    const steps = [reservation(2, 2)];
    expect(gateHistory(steps, 3)).toBe(steps);
    expect(gateHistory(steps, 9)).toEqual([]);
  });
});

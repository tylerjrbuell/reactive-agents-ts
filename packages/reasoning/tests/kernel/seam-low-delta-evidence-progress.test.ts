// Run: bun test packages/reasoning/tests/kernel/seam-low-delta-evidence-progress.test.ts --timeout 20000
//
// Forced-finish census (wiki/Experiments/2026-12-01-forced-finish-census.md):
// low_delta_guard fired during evidence progress at the baseline rate (8 of 17
// fires, 7 harmful). The guard now reads the shared `evidenceProgress`
// predicate (guard-adapters.ts) on every path: a low-token pass does not
// accrue the streak while the arbiter saw new evidence in the current OR the
// previous iteration. A true stall (no evidence in either) still fires.
//
// Direct-import pin of the "low-delta-guard" turn operation, default path (no
// long-horizon profile, no env var).
//
// RED-ON-CUT: pass `false` instead of `evidenceProgress(t.state)` to
// `nextLowDeltaCount` in turn-guard-operations.ts and the progress cases fail.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { makeKernelState, makeRunContract } from "../../src/testing/kernel-fixtures.js";
import { assess } from "../../src/kernel/assessment/assess.js";
import { appendEntries, type RunLedger } from "../../src/kernel/ledger/run-ledger.js";
import { GUARD_TURN_OPERATIONS } from "../../src/kernel/loop/turn-guard-operations.js";
import { openTurnScope } from "../../src/kernel/loop/turn-operations.js";
import type { IterationCarrier, IterationConfig } from "../../src/kernel/loop/iterate-pass.js";
import type { KernelContext } from "../../src/kernel/state/kernel-state.js";

const ITER = 5;
const MAX = 14;

const writeAt = (i: number): RunLedger =>
  appendEntries([], [
    { kind: "tool-invocation", iteration: i, toolName: "file-write", args: { path: `./f${i}.md`, content: "x" }, toolCallId: `w${i}` },
    { kind: "tool-result", iteration: i, toolName: "file-write", success: true, preview: `Wrote 1 bytes to ./f${i}.md`, toolCallId: `w${i}` },
  ]);

/** One low-token pass (delta 10) at iteration 5 with a streak of 1 already. */
async function lowDeltaPass(ledger: RunLedger) {
  const contract = makeRunContract({});
  const assessment = assess(contract, ledger, { iteration: ITER, maxIterations: MAX, tokensUsed: 0, costUsd: 0 });
  const carrier: IterationCarrier = {
    state: makeKernelState({
      taskId: "low-delta-progress",
      iteration: ITER,
      tokens: 1010,
      consecutiveLowDeltaCount: 1,
      output: "partial draft",
      meta: { assessment },
    }),
    currentInput: { task: "Write the files.", availableToolSchemas: [] },
    currentOptions: { maxIterations: MAX, strategy: "reactive", taskId: "low-delta-progress" },
    currentContext: {} as KernelContext,
    prevActionCount: 0, prevStepCount: 0, prevStepCountForLearn: 0, prevDecisionLogCountForLearn: 0,
    prevArtifactCount: 0, consecutiveStalled: 0, requiredToolRedirects: 0, requiredToolNudgeCount: 0,
    failureRecoveryRedirects: 0, switchCount: 0, triedStrategies: ["reactive"], autoCheckpointed: false,
    mutableScratchpad: new Map(),
  };
  const t = openTurnScope(carrier);
  t.pass.prevTokens = 1000;
  const cfg = {
    options: { maxIterations: MAX, strategy: "reactive" },
    tierGuards: { tokenDeltaThreshold: 300 },
    profile: { tier: "local" },
  } as IterationConfig;
  const signal = await Effect.runPromise(GUARD_TURN_OPERATIONS["low-delta-guard"](t, cfg));
  return { signal, streak: t.state.consecutiveLowDeltaCount, assessment };
}

describe("low_delta_guard reads evidenceProgress (default path)", () => {
  it("evidence in the previous iteration, none yet in this one: the streak resets, no exit", async () => {
    const { signal, streak, assessment } = await lowDeltaPass(writeAt(ITER - 1));
    expect(assessment.evidenceDelta).toBe(0);
    expect(assessment.previousEvidenceDelta).toBeGreaterThan(0);
    expect(streak).toBe(0);
    expect(signal).toBe("next");
  });

  it("evidence in the current iteration: the streak resets, no exit", async () => {
    const { signal, streak } = await lowDeltaPass(writeAt(ITER));
    expect(streak).toBe(0);
    expect(signal).toBe("next");
  });

  it("a true stall (last evidence two iterations back) still accrues and proposes the exit", async () => {
    const { signal, streak, assessment } = await lowDeltaPass(writeAt(ITER - 2));
    expect(assessment.evidenceDelta).toBe(0);
    expect(assessment.previousEvidenceDelta).toBe(0);
    expect(streak).toBe(2);
    expect(signal).not.toBe("next");
  });
});

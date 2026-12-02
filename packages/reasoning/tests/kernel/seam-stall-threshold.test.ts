// Run: bun test packages/reasoning/tests/kernel/seam-stall-threshold.test.ts --timeout 20000
//
// The stall threshold is an explicit kernel value (`StallPolicy.stallThreshold`,
// `.withStallPolicy({ stallThreshold })`). Unset, it keeps today's values: 4 with
// a reactive controller, 2 without, the long-horizon scaled values under that
// profile. Set, it is used as is whether or not a controller is present, so a
// measurement that removes the controller does not also move the stall
// handling (fork-replay hooks, 2026-12-02).
//
// The pure resolver is pinned, then the real `stall` turn operation: the
// required-tool nudge fires exactly when the stalled count reaches the
// threshold in force. RED-ON-CUT: make the stall operation ignore
// `t.currentInput.stallPolicy` (pass `undefined` to `stallThresholdInForce`).
import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import {
  DEFAULT_STALL_THRESHOLD,
  DEFAULT_STALL_THRESHOLD_WITH_CONTROLLER,
  stallThresholdInForce,
} from "../../src/kernel/state/stall-policy.js";
import { GUARD_TURN_OPERATIONS } from "../../src/kernel/loop/turn-guard-operations.js";
import { openTurnScope, type TurnScope } from "../../src/kernel/loop/turn-operations.js";
import type { IterationConfig } from "../../src/kernel/loop/iterate-pass.js";
import {
  initialKernelState,
  transitionState,
  type KernelContext,
  type KernelInput,
  type StallPolicy,
} from "../../src/kernel/state/kernel-state.js";
import type { StrategyServices } from "../../src/kernel/utils/service-utils.js";
import { makeStrategyServices } from "../../src/testing/kernel-fixtures.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";

const HORIZON = { stallThreshold: 5, stallThresholdRI: 6 };

describe("stallThresholdInForce", () => {
  it("unset: today's defaults (4 with a controller, 2 without)", () => {
    expect(DEFAULT_STALL_THRESHOLD_WITH_CONTROLLER).toBe(4);
    expect(DEFAULT_STALL_THRESHOLD).toBe(2);
    expect(stallThresholdInForce(undefined, true)).toBe(4);
    expect(stallThresholdInForce(undefined, false)).toBe(2);
    expect(stallThresholdInForce({}, true)).toBe(4);
  });

  it("unset under the long-horizon profile: the profile's scaled values", () => {
    expect(stallThresholdInForce(undefined, true, HORIZON)).toBe(6);
    expect(stallThresholdInForce(undefined, false, HORIZON)).toBe(5);
  });

  it("set: used as is, with or without a controller, under any profile", () => {
    for (const controller of [true, false]) {
      expect(stallThresholdInForce({ stallThreshold: 4 }, controller)).toBe(4);
      expect(stallThresholdInForce({ stallThreshold: 3 }, controller, HORIZON)).toBe(3);
    }
  });

  it("fractions floor; values below 1 and non-finite values are ignored", () => {
    expect(stallThresholdInForce({ stallThreshold: 3.9 }, false)).toBe(3);
    expect(stallThresholdInForce({ stallThreshold: 0 }, false)).toBe(2);
    expect(stallThresholdInForce({ stallThreshold: -2 }, true)).toBe(4);
    expect(stallThresholdInForce({ stallThreshold: Number.NaN }, true)).toBe(4);
    expect(stallThresholdInForce({ stallThreshold: Number.POSITIVE_INFINITY }, false)).toBe(2);
  });
});

// ── through the real stall turn operation ──────────────────────────────────────

const REQUIRED = ["file-write"] as const;

/** A stub controller: the stall operation only checks its presence. */
const controller: StrategyServices["reactiveController"] = Option.some({ evaluate: () => Effect.succeed([]) });

function scopeOf(stallPolicy: StallPolicy | undefined, consecutiveStalled: number): TurnScope {
  const input: KernelInput = {
    task: "Write the facts to ./notes.md",
    requiredTools: [...REQUIRED],
    ...(stallPolicy !== undefined ? { stallPolicy } : {}),
  };
  const state = transitionState(
    initialKernelState({ maxIterations: 10, strategy: "reactive", kernelType: "react" }),
    { status: "thinking", iteration: 6 },
  );
  const t = openTurnScope({
    state,
    currentInput: input,
    currentOptions: { maxIterations: 10, strategy: "reactive", kernelType: "react" },
    currentContext: {} as KernelContext,
    prevActionCount: 0, prevStepCount: 0, prevStepCountForLearn: 0, prevDecisionLogCountForLearn: 0,
    prevArtifactCount: 0, consecutiveStalled, requiredToolRedirects: 0, requiredToolNudgeCount: 0,
    failureRecoveryRedirects: 0, switchCount: 0, triedStrategies: [], autoCheckpointed: false,
    mutableScratchpad: new Map(),
  });
  t.pass.laneDecision = { lane: "gather", canFinalize: false, missingRequiredTools: [...REQUIRED] };
  return t;
}

// Partial on purpose (gate-disposition-final.test.ts precedent): only the fields the stall operation reads.
type StallFields = Pick<
  IterationConfig,
  "profile" | "requiredTools" | "maxRequiredToolNudges" | "maxFailureRecoveryRedirects" | "emitLog" | "services"
>;
const cfgOf = (withController: boolean): IterationConfig => {
  const fields: StallFields = {
    profile: CONTEXT_PROFILES.mid,
    requiredTools: [...REQUIRED],
    maxRequiredToolNudges: 5,
    maxFailureRecoveryRedirects: 2,
    emitLog: () => Effect.void,
    services: makeStrategyServices(withController ? { reactiveController: controller } : {}),
  };
  return fields as IterationConfig;
};

/** Runs one stall operation after `stalledBefore` stalled iterations; true when stall handling acted (a nudge). */
async function stallActs(policy: StallPolicy | undefined, withController: boolean, stalledBefore: number): Promise<boolean> {
  const t = scopeOf(policy, stalledBefore);
  await Effect.runPromise(GUARD_TURN_OPERATIONS.stall(t, cfgOf(withController)).pipe(Effect.provide(TestLLMServiceLayer([]))));
  return t.requiredToolNudgeCount > 0;
}

describe("the stall turn operation uses the threshold in force", () => {
  it("default, no controller: acts at the 2nd stalled iteration, not the 1st", async () => {
    expect(await stallActs(undefined, false, 0)).toBe(false);
    expect(await stallActs(undefined, false, 1)).toBe(true);
  });

  it("default, with a controller: waits for the 4th stalled iteration", async () => {
    expect(await stallActs(undefined, true, 2)).toBe(false);
    expect(await stallActs(undefined, true, 3)).toBe(true);
  });

  it("explicit 4 without a controller behaves like the controller default", async () => {
    expect(await stallActs({ stallThreshold: 4 }, false, 2)).toBe(false);
    expect(await stallActs({ stallThreshold: 4 }, false, 3)).toBe(true);
  });

  it("explicit 2 with a controller behaves like the no-controller default", async () => {
    expect(await stallActs({ stallThreshold: 2 }, true, 0)).toBe(false);
    expect(await stallActs({ stallThreshold: 2 }, true, 1)).toBe(true);
  });
});

// Run: bun test packages/reasoning/tests/kernel/loop/phase-hooks-contract.test.ts --timeout 15000
//
// runPhaseHooks contract (GitHub #320): only `{ abort }` is acted on. Void
// returns pass through, and a `{ skip: true }` return is ignored (the kernel
// has no skip semantics), so the next hook still runs.
import { describe, expect, it } from "bun:test";
import { HarnessPipeline, RegistrationHarness, type Phase, type PhaseHookFn } from "@reactive-agents/core";
import { runPhaseHooks } from "../../../src/kernel/loop/phase-hooks.js";
import { initialKernelState } from "../../../src/kernel/state/kernel-state.js";

const state = initialKernelState({ maxIterations: 1, strategy: "reactive", kernelType: "react", taskId: "phase-hooks-contract" });

const pipelineOf = (hooks: readonly PhaseHookFn<Phase>[]): HarnessPipeline => {
  const reg = new RegistrationHarness();
  for (const hook of hooks) reg.before("think", hook);
  return new HarnessPipeline(reg._collected as ConstructorParameters<typeof HarnessPipeline>[0]);
};

describe("runPhaseHooks contract", () => {
  it("returns the abort of a hook that aborts and stops running later hooks", async () => {
    let later = false;
    const abort = { abort: "terminate", reason: "budget-limit" } as const;
    const result = await runPhaseHooks(pipelineOf([() => abort, () => { later = true; }]), "before", "think", 0, state);
    expect(result).toEqual(abort);
    expect(later).toBe(false);
  });

  it("passes through void hooks unchanged", async () => {
    let ran = 0;
    const result = await runPhaseHooks(pipelineOf([() => { ran++; }, async () => { ran++; }]), "before", "think", 1, state);
    expect(result).toBeUndefined();
    expect(ran).toBe(2);
  });

  it("ignores a skip return: no abort, later hooks still run", async () => {
    let later = false;
    const result = await runPhaseHooks(pipelineOf([() => ({ skip: true }), () => { later = true; }]), "before", "think", 0, state);
    expect(result).toBeUndefined();
    expect(later).toBe(true);
  });
});

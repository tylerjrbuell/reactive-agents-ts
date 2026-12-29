/**
 * Runner pin: a (small) model that parrots a harness-internal handoff summary
 * back as its terminal answer must not ship that text. The scripted kernel
 * emits the handoff block (built by `buildHandoffSummary`) as its terminal
 * output. Strategy switching, the old producer of that block, is retired; the
 * leak guard stays for any harness-internal text that reaches the model.
 */
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { runKernel } from "../../../src/kernel/loop/runner.js";
import {
  transitionState,
  type KernelState,
  type ThoughtKernel,
} from "../../../src/kernel/state/kernel-state.js";
import { makeStep } from "../../../src/kernel/capabilities/sense/step-utils.js";
import {
  buildHandoffSummary,
  looksLikeHarnessInternalText,
} from "../../../src/kernel/capabilities/verify/harness-internal-text.js";

const PARROT = buildHandoffSummary({
  switchNumber: 1,
  previousStrategy: "reactive",
  stepsCompleted: 0,
  failureReason: "tool-unavailable (web-search)",
  toolsCalled: [],
  permanentlyFailedTools: ["web-search"],
  keyObservations: [],
});

const parrotKernel = (): ThoughtKernel => (state: KernelState) =>
  Effect.succeed(
    transitionState(state, {
      status: "done",
      output: PARROT,
      iteration: state.iteration + 1,
      steps: [...state.steps, makeStep("thought", PARROT)],
    }),
  );

describe("handoff parrot as a terminal answer", () => {
  it("fixture is recognised as harness-internal text", () => {
    expect(looksLikeHarnessInternalText(PARROT)).toBe(true);
  });

  it("delivered output carries no handoff marker text", async () => {
    const result = await Effect.runPromise(
      runKernel(parrotKernel(), { task: "say hello" }, {
        maxIterations: 20,
        strategy: "reactive",
        kernelType: "react",
      }).pipe(Effect.provide(TestLLMServiceLayer())),
    );
    expect(result.output ?? "").not.toBe(PARROT);
    expect(looksLikeHarnessInternalText(result.output)).toBe(false);
    expect(result.output ?? "").not.toContain("Permanently unavailable tools");
  }, 15000);
});

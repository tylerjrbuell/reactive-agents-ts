import { describe, it, expect } from "bun:test";
import { initialKernelState, transitionState } from "../../src/kernel/state/kernel-state.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import {
  evaluateUnconsumedEvidenceGrounding,
  MIN_MODEL_SYNTHESIS_LENGTH,
} from "../../src/kernel/loop/runner-helpers/deliverable.js";

const base = () =>
  initialKernelState({ strategy: "reactive", kernelType: "reactive", maxIterations: 10 });
const longThought = (content: string) => content.padEnd(MIN_MODEL_SYNTHESIS_LENGTH, ".");
const storedObservation = () =>
  makeStep("observation", "result body", {
    storedKey: "k1",
    observationResult: makeObservationResult("web-search", true, "result body"),
  });

describe("unconsumed-evidence grounding: three states", () => {
  it("no unconsumed evidence -> not-evaluated", () => {
    const thought = makeStep("thought", longThought("a long synthesizing thought"));
    const s = transitionState(base(), { steps: [thought] });
    expect(evaluateUnconsumedEvidenceGrounding(s).grounded).toBe("not-evaluated");
  });

  it("unconsumed evidence, no qualifying thought -> not-evaluated", () => {
    let s = transitionState(base(), { steps: [storedObservation()] });
    s = { ...s, scratchpad: new Map([["k1", "stored evidence"]]) };
    expect(evaluateUnconsumedEvidenceGrounding(s).grounded).toBe("not-evaluated");
  });

  it("unconsumed evidence + thought, nothing resolvable in scratchpad -> not-evaluated", () => {
    const thought = makeStep("thought", longThought("a long synthesizing thought"));
    const s = transitionState(base(), { steps: [storedObservation(), thought] });
    const check = evaluateUnconsumedEvidenceGrounding({ ...s, scratchpad: new Map() });
    expect(check.evidence).toBeUndefined();
    expect(check.grounded).toBe("not-evaluated");
  });

  it("comparison ran, thought lacks evidence -> ungrounded", () => {
    const thought = makeStep("thought", longThought("unrelated synthesis"));
    let s = transitionState(base(), { steps: [storedObservation(), thought] });
    s = { ...s, scratchpad: new Map([["k1", "stored evidence 42"]]) };
    expect(evaluateUnconsumedEvidenceGrounding(s).grounded).toBe("ungrounded");
  });

  it("comparison ran, thought contains evidence -> grounded", () => {
    const thought = makeStep("thought", longThought("synthesis: stored evidence 42 -- done"));
    let s = transitionState(base(), { steps: [storedObservation(), thought] });
    s = { ...s, scratchpad: new Map([["k1", "stored evidence 42"]]) };
    expect(evaluateUnconsumedEvidenceGrounding(s).grounded).toBe("grounded");
  });
});

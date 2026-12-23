// Run: bun test packages/runtime/tests/strict-budget-terminated-by.test.ts --timeout 20000
/**
 * #527: a strict pre-call budget refusal (`withBudget({ costLimit, strict: true })`,
 * nothing fits one call's worst case) reports `terminatedBy: "budget_exceeded"`
 * on `run()` and `runStream()`, not `max_iterations`.
 */
import { describe, expect, it } from "bun:test";
import { ReactiveAgents } from "../src/index.js";
import { deriveGoalAchieved } from "../src/builder/helpers.js";
import { BARE_BUILDER_THROWS_ON, runDisposition } from "../src/engine/finalize/derive-outcome.js";
import { classifyComplexity, deriveRunOutcome } from "../src/engine/util.js";

const MODEL = "strict-test-model";

/** Priced model, but a cost limit far below one call's worst case: nothing fits. */
const refusedAgent = (explicitReasoning: boolean) => {
  const b = ReactiveAgents.create()
    .withName("strict-refusal")
    .withProvider("test")
    .withModel(MODEL)
    .withTestScenario([{ text: "FINAL ANSWER: done" }])
    .withModelPricing({ [MODEL]: { input: 1, output: 1000 } })
    .withBudget({ costLimit: 0.00000001, strict: true });
  return (explicitReasoning ? b.withReasoning() : b).build();
};

describe("strict budget refusal reports budget_exceeded (#527)", () => {
  it("runStream() final result carries terminatedBy budget_exceeded", async () => {
    const agent = await refusedAgent(true);
    try {
      let seen: { success: boolean | undefined; terminatedBy: string | undefined } | undefined;
      for await (const ev of agent.runStream("say hi")) {
        if (ev._tag === "StreamCompleted") seen = { success: ev.success, terminatedBy: ev.terminatedBy };
      }
      expect(seen?.success).toBe(false);
      expect(seen?.terminatedBy).toBe("budget_exceeded");
    } finally {
      await agent.dispose();
    }
  }, 20000);

  it("run() result carries terminatedBy budget_exceeded (explicit reasoning resolves)", async () => {
    const agent = await refusedAgent(true);
    try {
      const result = await agent.run("say hi");
      expect(result.success).toBe(false);
      expect(result.terminatedBy).toBe("budget_exceeded");
      expect(result.goalAchieved).toBe(false);
    } finally {
      await agent.dispose();
    }
  }, 20000);

  it("a bare builder still rejects, as it did when this stop was labelled max_iterations", async () => {
    const agent = await refusedAgent(false);
    try {
      await expect(agent.run("say hi")).rejects.toThrow(/budget_exceeded/);
    } finally {
      await agent.dispose();
    }
  }, 20000);
});

describe("budget_exceeded sits in the max_iterations class at every runtime switch", () => {
  it("deriveGoalAchieved is false", () => {
    expect(deriveGoalAchieved("budget_exceeded")).toBe(false);
  });
  it("bare builder throws on it and runDisposition rejects only bare", () => {
    expect(BARE_BUILDER_THROWS_ON.has("budget_exceeded")).toBe(true);
    expect(runDisposition({ terminatedBy: "budget_exceeded" }, { enableReasoning: false })._tag).toBe("rejected");
    expect(runDisposition({ terminatedBy: "budget_exceeded" }, { enableReasoning: true })._tag).toBe("resolved");
  });
  it("outcome and complexity classes match max_iterations", () => {
    expect(deriveRunOutcome("budget_exceeded", false)).toBe(deriveRunOutcome("max_iterations", false));
    expect(classifyComplexity(1, undefined, 0, "budget_exceeded")).toBe(classifyComplexity(1, undefined, 0, "max_iterations"));
  });
});

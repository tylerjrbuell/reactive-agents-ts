import { describe, test, expect } from "bun:test";
import {
  createSubAgentExecutor,
  finalizeSubAgentResult,
  subAgentResultForDisplay,
} from "../src/adapters/agent-tool-adapter.js";

// Helper to build an executor backed by a fake executeFn that returns
// the given output string directly.
const makeExecutor = (output: string, success = true) => {
  const executeFn = async (_opts: unknown) => ({
    output,
    success,
    tokensUsed: 10,
    stepsCompleted: 1,
  });
  return createSubAgentExecutor(
    { name: "test-agent" },
    executeFn as Parameters<typeof createSubAgentExecutor>[1],
  );
};

describe("sub-agent result formatting", () => {
  test("short factual answer passes through without wrapping", async () => {
    const executor = makeExecutor("120");
    const result = await executor("What is the answer?");
    expect(result.summary).toBe("120");
  });

  test("FINAL ANSWER: prefix is stripped (plain)", async () => {
    const executor = makeExecutor("FINAL ANSWER: 120");
    const result = await executor("What is the answer?");
    expect(result.summary).toBe("120");
  });

  test("FINAL ANSWER: prefix is stripped (bold markdown)", async () => {
    const executor = makeExecutor("**FINAL ANSWER**: 120");
    const result = await executor("What is the answer?");
    expect(result.summary).toBe("120");
  });

  test("FINAL ANSWER: prefix stripped case-insensitively", async () => {
    const executor = makeExecutor("final answer: The result is 42.");
    const result = await executor("What is the answer?");
    expect(result.summary).toBe("The result is 42.");
  });

  test("Thought: prefix is stripped", async () => {
    const executor = makeExecutor("Thought: I should compute 6*7 = 42");
    const result = await executor("Math question");
    expect(result.summary).toBe("I should compute 6*7 = 42");
  });

  test("Answer: prefix is stripped", async () => {
    const executor = makeExecutor("Answer: Paris");
    const result = await executor("Capital of France?");
    expect(result.summary).toBe("Paris");
  });

  test("short answer (≤500 chars) passes through verbatim without truncation", async () => {
    const shortAnswer = "The answer is 42.";
    const executor = makeExecutor(shortAnswer);
    const result = await executor("Give me a short answer");
    expect(result.summary).toBe(shortAnswer);
    expect(result.summary.includes("omitted")).toBe(false);
  });

  test("answer just at 500 chars is not truncated", async () => {
    const exactly500 = "A".repeat(500);
    const executor = makeExecutor(exactly500);
    const result = await executor("Long but not too long");
    expect(result.summary).toBe(exactly500);
    expect(result.summary.includes("omitted")).toBe(false);
  });

  test("long output (>1200 chars) is preserved in full without silent omission", async () => {
    const longOutput = `${"H".repeat(600)}MIDDLE_SENTINEL${"M".repeat(3800)}${"T".repeat(600)}`;
    const executor = makeExecutor(longOutput);
    const result = await executor("Long output task");

    expect(result.summary).toBe(longOutput);
    expect(result.summary).toContain("MIDDLE_SENTINEL");
    expect(result.summary).not.toContain("chars omitted");
    expect(result.summary.length).toBe(longOutput.length);
  });

  test("output between 501 and 1200 chars is kept as-is", async () => {
    const mediumOutput = "C".repeat(800);
    const executor = makeExecutor(mediumOutput);
    const result = await executor("Medium output task");
    expect(result.summary).toBe(mediumOutput);
    expect(result.summary.includes("omitted")).toBe(false);
  });

  test("empty output returns empty string without crash", async () => {
    const executor = makeExecutor("");
    const result = await executor("Empty task");
    expect(result.summary).toBe("");
  });

  test("FINAL ANSWER prefix stripped then short answer passes through", async () => {
    // After stripping "FINAL ANSWER: " the remaining text is ≤500 chars
    const executor = makeExecutor("FINAL ANSWER: The capital of France is Paris.");
    const result = await executor("Capital of France?");
    expect(result.summary).toBe("The capital of France is Paris.");
    expect(result.summary.includes("FINAL")).toBe(false);
  });

  test("success flag is preserved", async () => {
    const executor = makeExecutor("done", true);
    const result = await executor("task");
    expect(result.success).toBe(true);
  });

  test("failure flag is preserved", async () => {
    const executor = makeExecutor("error occurred", false);
    const result = await executor("failing task");
    expect(result.success).toBe(false);
  });

  test("tokensUsed is forwarded", async () => {
    const executeFn = async (_opts: unknown) => ({
      output: "result",
      success: true,
      tokensUsed: 999,
      stepsCompleted: 2,
    });
    const executor = createSubAgentExecutor(
      { name: "token-test" },
      executeFn as Parameters<typeof createSubAgentExecutor>[1],
    );
    const result = await executor("task");
    expect(result.tokensUsed).toBe(999);
    expect(result.stepsCompleted).toBe(2);
  });

  test("finalizeSubAgentResult preserves a concise 1.5-2KB 5-item summary intact without mid-word clipping", () => {
    const fiveItemSummary = [
      "Top 5 verified stays in Asheville, NC for Oct 10-13:",
      "",
      "1. Blue Ridge Cedar Cabin — $189/night (4.96★, 214 reviews). Private hot tub, mountain-view deck, fast Wi-Fi, 12 minutes from downtown. Cancellation: free until Oct 5. URL: https://example.com/rooms/10101",
      "2. West Asheville Craftsman Bungalow — $162/night (4.91★, 178 reviews). Walkable to Haywood Road cafes, fenced backyard, EV charger, dedicated workspace. Cancellation: free until Oct 7. URL: https://example.com/rooms/20202",
      "3. River Arts Loft Studio — $145/night (4.88★, 132 reviews). Exposed brick industrial loft overlooking the French Broad River, full kitchen, free parking. Cancellation: moderate policy. URL: https://example.com/rooms/30303",
      "4. Pisgah Forest A-Frame Retreat — $210/night (4.98★, 95 reviews). Secluded 2-acre wooded lot near trailheads, wood-burning stove, outdoor firepit, star-gazing loft. Cancellation: free until Oct 3. URL: https://example.com/rooms/40404",
      "5. Historic Montford Victorian Suite — $174/night (4.94★, 161 reviews). Restored 1910 porch suite, 10-minute walk to downtown dining, clawfoot tub, breakfast basket included. Cancellation: free until Oct 6. URL: https://example.com/rooms/50505",
      "",
      "Recommendation: Option 1 offers the best overall value for mountain views plus private hot tub access, while Option 2 is ideal for walkability to restaurants and coffee shops without a car. Option 4 suits guests prioritizing forest seclusion and trailhead proximity. All five listings were confirmed available for the requested dates with transparent total pricing.",
    ].join("\n");

    expect(fiveItemSummary.length).toBeGreaterThanOrEqual(1500);
    expect(fiveItemSummary.length).toBeLessThanOrEqual(2000);

    const finalized = finalizeSubAgentResult(
      { name: "stay-researcher" },
      {
        output: `FINAL ANSWER: ${fiveItemSummary}`,
        success: true,
        tokensUsed: 4200,
        stepsCompleted: 3,
      },
    );

    expect(finalized.summary).toBe(fiveItemSummary);
    expect(finalized.summary).toContain("5. Historic Montford Victorian Suite");
    expect(finalized.summary).toEndWith("transparent total pricing.");

    const forDisplay = subAgentResultForDisplay(finalized) as { summary: string };
    expect(forDisplay.summary).toBe(fiveItemSummary);
  });
});

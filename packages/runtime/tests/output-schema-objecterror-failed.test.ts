/**
 * A final answer that is JSON but breaks the output schema on a value it
 * provided (an out-of-enum member) must surface as a failed run with a
 * path-bearing `objectError`, never be rewritten by extraction (#528), and a
 * result carrying `objectError` is never a success (#525) on both `run()` and
 * `runStream()`.
 */
import { describe, expect, test } from "bun:test";
import { ReactiveAgents } from "../src/builder.js";
import type { AgentStreamEvent } from "../src/stream-types.js";

const VERDICT = {
  type: "object",
  properties: { verdict: { enum: ["flake", "infra", "real"] } },
  required: ["verdict"],
} as const;

// The first turn is the agent's answer; if extraction ran it would get the rewriting turn.
const turns = [
  { match: "Respond with ONLY a single JSON object", text: '{"verdict":"decline"}' },
  { json: { verdict: "real" } },
  { text: '{"verdict":"decline"}' },
] as const;

type Completed = Extract<AgentStreamEvent, { _tag: "StreamCompleted" }>;

describe("objectError makes the result a failed run", () => {
  test("run(): out-of-enum answer -> objectError, no object, success false, outcome failed, receipt rejected", async () => {
    const agent = await ReactiveAgents.create().withTestScenario([...turns]).withOutputSchema(VERDICT).build();
    try {
      const r = await agent.run("Classify the failure");
      expect(r.object).toBeUndefined();
      expect(r.objectError).toContain("object.verdict");
      expect(r.success).toBe(false);
      expect(r.outcome).toBe("failed");
      expect(r.error).toBe(`outputSchema validation failed: ${r.objectError}`);
      expect(r.receipt?.verifierVerdict).toBe("reject");
    } finally {
      await agent.dispose();
    }
  }, 20000);

  test("run(): onParseFail throw rejects with the path-bearing issue", async () => {
    const agent = await ReactiveAgents.create()
      .withTestScenario([...turns])
      .withOutputSchema(VERDICT, { onParseFail: "throw" })
      .build();
    try {
      await expect(agent.run("Classify the failure")).rejects.toThrow(/object\.verdict/);
    } finally {
      await agent.dispose();
    }
  }, 20000);

  test("runStream(): StreamCompleted carries objectError and reports failure", async () => {
    const agent = await ReactiveAgents.create().withTestScenario([...turns]).build();
    try {
      const events: AgentStreamEvent[] = [];
      for await (const e of agent.runStream("Classify the failure", { outputSchema: VERDICT })) events.push(e);
      const done = events.at(-1) as Completed;
      expect(done._tag).toBe("StreamCompleted");
      expect(done.object).toBeUndefined();
      expect(done.objectError).toContain("object.verdict");
      expect(done.success).toBe(false);
      expect(done.outcome).toBe("failed");
      expect(done.error).toBe(`outputSchema validation failed: ${done.objectError}`);
      expect(done.receipt?.verifierVerdict).toBe("reject");
    } finally {
      await agent.dispose();
    }
  }, 20000);
});

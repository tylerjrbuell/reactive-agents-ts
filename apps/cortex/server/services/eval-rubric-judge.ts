/**
 * The default rubric judge for eval cases: one tool-less, single-shot agent call on the provider and
 * model the graded run used, the same shape as the goal checker's rubric call (`chat-goal-service.ts`).
 * It answers one word, `pass` or `fail`; anything else is `inconclusive`, never a guessed pass. Its cost
 * is reported so a result can show what grading spent beside what the run spent.
 *
 * The framework's calibrated judge (`.withJudgment()`, `gradeRubric`) is not used here: it is reachable
 * only from inside an agent, and `@reactive-agents/eval` has no standalone entry that takes a judge
 * service (reported as a framework gap), so a rubric here is an uncalibrated model reading.
 */
import { buildCortexAgent } from "./build-cortex-agent.js";
import { UTILITY_AGENT_PARAMS, utilityOutput, utilityPrompt } from "./utility-agent.js";
import type { RubricAnswer, RubricJudge } from "./eval-expectations.js";

/** Most output characters a judge reads. */
const JUDGE_OUTPUT_CHARS = 6_000;

/** Parse a judge reply to one verdict word. Exactly one of `pass` / `fail` as a word decides; otherwise undecided. Pure. */
export function parseRubricReply(raw: string): RubricAnswer {
  const pass = /\bpass(es|ed)?\b/i.test(raw);
  const fail = /\bfail(s|ed)?\b/i.test(raw);
  if (pass === fail) return { verdict: "inconclusive", reason: raw.trim() === "" ? "The judge gave no answer" : "The judge did not answer pass or fail" };
  return { verdict: pass ? "pass" : "fail", reason: pass ? "The judge found the criterion met" : "The judge found the criterion not met" };
}

/** A rubric judge on the given provider and model (the model is the run's own, so the check needs no other key). */
export function makeUtilityRubricJudge(provider: string, model: string | undefined): RubricJudge {
  return async ({ task, output, criterion }) => {
    const agent = await buildCortexAgent({
      agentName: "eval-judge",
      ...UTILITY_AGENT_PARAMS,
      provider,
      ...(model ? { model } : {}),
      temperature: 0,
    });
    try {
      const out = await agent.run(
        utilityPrompt(
          `Task given to an agent:\n${task.slice(0, 2_000)}\n\nCriterion the answer must meet:\n${criterion}\n\nThe agent's answer:\n${output.slice(0, JUDGE_OUTPUT_CHARS)}`,
          "Judge the answer against the criterion. Reply with exactly one word: pass (the criterion is met) or fail (it is not).",
        ),
        { origin: "cortex-utility" },
      );
      const cost = out.metadata?.cost;
      return { ...parseRubricReply(utilityOutput(out)), ...(typeof cost === "number" && Number.isFinite(cost) ? { costUsd: cost } : {}) };
    } finally {
      await agent.dispose();
    }
  };
}

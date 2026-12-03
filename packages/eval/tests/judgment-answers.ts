import { Effect } from "effect";
import { JudgmentUnsupported } from "@reactive-agents/judgment";
import type { JudgmentAnswer, JudgmentAnswers, JudgmentService, QuestionSpecs } from "@reactive-agents/judgment";

/**
 * `listModels` for JudgmentService fakes: fails `JudgmentUnsupported`, which is
 * what the real service returns for a backend with no model catalog. Eval
 * scoring never reads the catalog, so a fake needs it only to satisfy the type.
 */
export const listModelsUnsupported: JudgmentService["Type"]["listModels"] = () =>
  Effect.fail(new JudgmentUnsupported({ message: "judgment fixture has no model catalog" }));

/** Check dynamic judgment fixtures before narrowing them to their request keys. */
export function hasExactJudgmentAnswerKeys<Q extends QuestionSpecs>(
  questions: Q,
  answers: Readonly<Record<string, JudgmentAnswer>>,
): answers is JudgmentAnswers<Q> {
  const questionIds = Object.keys(questions);
  const answerIds = Object.keys(answers);
  return questionIds.length === answerIds.length && questionIds.every((id) => Object.hasOwn(answers, id));
}

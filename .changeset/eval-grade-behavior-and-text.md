---
"@reactive-agents/eval": patch
---

`EvalCase.expectedBehavior` is now graded. It was declared but the runner ignored it. `shouldUseTool`, `shouldAskUser`, `maxSteps` and `maxCost` each become one check, graded from what the run did with no judge call. A `SuiteAgentRunner` can report `toolsCalled` and `askedUser` next to its `metrics`. A fact the runner does not report makes its check `inconclusive`, never a pass.

Cases can also declare free-text checks over the final output: `text: [{ kind: "contains" | "not-contains", value, caseInsensitive? } | { kind: "matches", pattern, flags? }]`. An invalid regular expression grades `inconclusive` and does not throw. The pure graders `gradeBehavior(expected, { toolsCalled, steps, costUsd })` and `gradeText(checks, output)` are exported.

A case with `expectedBehavior` or `text` is graded like a `structured` case. Its checks show in `checks`, with scores under the `behavior` and `text` dimensions, and the suite's judge dimensions are not scored for it. A `rubric` is asked only after every deterministic check passes. For example, the bundled `tool-selection` suite now grades whether the expected tool was called instead of judging accuracy and relevance.

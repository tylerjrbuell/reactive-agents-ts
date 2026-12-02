---
"@reactive-agents/eval": patch
---

`EvalCase.expectedBehavior` is now graded. It was declared but the runner ignored it. `shouldUseTool`, `shouldAskUser`, `maxSteps` and `maxCost` each become one check, graded from what the run did with no judge call. A `SuiteAgentRunner` can report `toolsCalled` and `askedUser` next to its `metrics`. A fact the runner does not report makes its check `inconclusive`, never a pass.

Cases can also declare free-text checks over the final output: `text: [{ kind: "contains" | "not-contains", value, caseInsensitive? } | { kind: "matches", pattern, flags? }]`. An invalid regular expression grades `inconclusive` and does not throw. The pure graders `gradeBehavior(expected, { toolsCalled, steps, costUsd })` and `gradeText(checks, output)` are exported.

A case with `expectedBehavior` or `text` is graded like a `structured` case. Its checks show in `checks`, with scores under the `behavior` and `text` dimensions, and the suite's judge dimensions are not scored for it. A `rubric` is asked only after every deterministic check passes.

A definite failure now outranks an inconclusive check. A graded case with any failing check gets verdict `fail`, even when other checks are `inconclusive`, so a regression suite never hides a known failure behind an unknown. A case with no failing check and at least one `inconclusive` check stays `inconclusive`. Neither counts as passed. A dimension with a failure is still scored: its undecided checks count as not passed, and its details name the failures and the number of inconclusive checks. `error` is set only for an `inconclusive` case. For example, the bundled `tool-selection` suite now grades whether the expected tool was called instead of judging accuracy and relevance.

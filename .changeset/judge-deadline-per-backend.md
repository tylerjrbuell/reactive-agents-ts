---
"@reactive-agents/judgment": minor
"@reactive-agents/tools": patch
"@reactive-agents/runtime": patch
"@reactive-agents/cortex": patch
---

The approval judge waits as long as its backend normally needs: 10 s for `ollama`, 3 s for every other backend (it was 3 s for all). A shared local GPU takes about 4 s, so safe calls never ran without a person. A `timeoutMs` set with `.withJudgment()` now also applies to approvals; `answerForMe.timeoutMs` still wins. A judge that runs out of time still leaves the call to a person. New in judgment: `defaultAnswerTimeoutMs(backend)` and the `JudgmentBackendName` type.

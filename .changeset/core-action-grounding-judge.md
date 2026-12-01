---
"@reactive-agents/core": minor
---

Add the shared action-grounding judge to `@reactive-agents/core`: `judgeActionGrounding({ task, answer, toolResults })` returns whether a run that asked for a change made one (`no-action` / `action-failed` verdicts with call counts), from neutral `{ toolName, success, refused? }` tool results. Also exports `requestedChange`, `claimedChange`, `tallyActionCalls`, `isActionTool`, `verifyCommandFailure`, the `NOT_A_CLAIM` / `sentenceAt` helpers, and the `META_TOOLS`, `HARNESS_PSEUDO_TOOLS` and `READ_ONLY_TOOLS` sets. Pure and deterministic; the verb heuristics read English text. The runtime gate and `rax-diagnose` will share this one copy.

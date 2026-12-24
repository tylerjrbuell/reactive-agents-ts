---
"@reactive-agents/reasoning": patch
---

In detach mode the act capability now asks an approval policy's `preJudge` (the `answer-for-me` judge) about each gated call before pausing the run. `approve` runs the call this iteration with no pause, `deny` refuses it with the judge's reason, and `escalate`, a defect, a `timeoutMs` overrun or a missing `preJudge` pauses for the human card as before. A resumed call is never judged again. Runs without `preJudge` behave exactly as before.

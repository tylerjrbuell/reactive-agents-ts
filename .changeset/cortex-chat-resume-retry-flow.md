---
"@reactive-agents/cortex": patch
---

Cortex chat offers the resume flow that fits why a turn stopped. A reply you paused offers Resume only; a reply you stopped offers Continue (the same run) and Retry (run the turn again); an error, loop guard, iteration limit or timeout offers Retry, with Continue, a note and extra iterations behind an Adjust option that explains why it may help; a crash offers Resume and Retry. Typing just "continue" or "resume" in the composer while a stopped turn is offered resumes that run instead of starting a new turn and losing the saved place. The card, the turn status chip and the pause and stop toasts use the same wording, and "steps" is now "iterations".

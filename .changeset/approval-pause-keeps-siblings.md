---
"@reactive-agents/reasoning": patch
---

A run that pauses for approval no longer loses the other tool calls the model made in the same turn. The calls before the one that needs approval run first. The calls after it are saved with the paused run and run in order once you approve or deny. If one of them also needs approval, the run pauses again for it. Approving one call never approves another. These extra steps do not use up the run's iteration limit: a resumed run still stops at the same number of model calls. A final answer the model wrote in the same turn as the paused call is set aside, and the model answers again after your decision.

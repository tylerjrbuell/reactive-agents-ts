---
"@reactive-agents/reasoning": patch
---

A plan-mode run is no longer failed as an abstention. Plan posture withholds every work tool on purpose, so the give-up gate no longer reads "no tool evidence" or "I can't run that here" as giving up: the plan (or the model's explanation) ships with the run's own status. A plan-mode answer that claims an action was done, on a harness-forced stop, is still abstained and dropped, because nothing ran. Runs in the default execute posture are unchanged.

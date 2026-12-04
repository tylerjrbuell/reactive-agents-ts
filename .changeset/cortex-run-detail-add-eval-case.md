---
"@reactive-agents/cortex": patch
---

Run detail has an "Add eval case" button in the header, using the same save drawer and `/api/evals` flow as chat's "Save as eval case". The case input is the run's task. Runs reported from outside Cortex (no launch snapshot) can now be saved too: the server reads the task from the run's `AgentStarted` event and the provider, model and strategy from the run row. The button is disabled with a reason when the run is unfinished, recorded no task, or the task was clipped.

---
"@reactive-agents/runtime": patch
---

A fork or a `newRun` continuation of a run that waits for an approval or a question can be answered. It failed with `DurableRunNotFoundError`. An answered run also keeps its owner (`userId`, `orgId`), its link to the run it came from, and its iteration cap.

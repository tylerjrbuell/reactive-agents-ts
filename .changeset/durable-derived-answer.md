---
"@reactive-agents/runtime": patch
---

A fork or a `newRun` continuation of a run that waits for an approval or a question can be answered. It failed with `DurableRunNotFoundError`. Answering a run no longer clears what its stored row names: its owner (`userId`, `orgId`), its link to the run it came from, and its working directory. An answered fork or continuation also keeps its raised iteration cap.

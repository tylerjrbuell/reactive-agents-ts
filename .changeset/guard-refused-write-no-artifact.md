---
"@reactive-agents/reasoning": patch
---

A file write that a harness guard refused no longer counts as a written file. Before, the guard's answer to the refused call (marked as answered so the model reads it as a reply, not a tool failure) recorded an `artifact` in the run ledger and met the task's "produce the file" requirement, so a run could end `success` with the file never written (a local model ended `success` with 2 of 6 requested files written). Now neither the artifact ledger nor the exit gate's file check counts a guard answer: the requirement stays unmet until a write actually runs.

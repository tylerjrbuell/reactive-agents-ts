---
"@reactive-agents/runtime": patch
---

A durable run that pauses for an approval or a question now always continues from the point where it paused. With `.withDurableRuns({ checkpointEvery })` above 1, a run started with `runStream()` could pause without storing its paused state. The answer then restarted it from an older checkpoint, so tool calls that had already run could run again and the run asked for the same approval twice. The last checkpoint before a pause, a loop stop or another interruption is now stored whatever its number. Other checkpoints still follow `checkpointEvery`. `run()` also waits for that checkpoint to be stored before it returns a paused run, which matters with a slow custom run store.

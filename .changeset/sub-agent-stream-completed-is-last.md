---
"@reactive-agents/runtime": patch
---

`runStream({ density: "full" })`: a sub-agent's `StreamCompleted` is now its last `SubAgentActivity` chunk. Events the child's background work published later (its memory flush) could previously arrive after the root's final-answer `TextDelta`. Those late chunks are no longer forwarded to the stream; the events still reach the EventBus.

---
"@reactive-agents/reasoning": minor
---

The kernel now applies steering messages (user input queued onto a live run). At each pass boundary whose next kernel step is a model call, after the run-control checkpoint, it drains `RunControllerLike.drainSteering()` and appends each message to the conversation as a user turn, in the order queued. The next model call sees it, and compaction never drops it. Each applied message publishes `UserSteeringApplied` and is recorded as a `user-steering` ledger fact, so `rax-diagnose` can attribute behavior to it. The drain does not change the iteration count or the number of model calls, never lands between a tool call and its result, and a stop leaves the queue unconsumed. Controllers without `drainSteering` behave as before.

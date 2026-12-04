---
"@reactive-agents/reasoning": patch
---

Steering review fixes in the kernel. Steering is reactive-kernel only in this release: the shared drain leaves the message queued, and publishes no `UserSteeringApplied`, for plan-execute, plan-execute-reflect, reflexion and tree-of-thought, whose passes start with fresh kernel state; the message comes back as unconsumed steering at run end. A steering message drained between a thinking-runaway recovery turn and its retry no longer re-enables thinking for the retry. The repetition guard's failed-resend refusal now says how many identical calls failed when some of them succeeded, instead of claiming every one failed. The `UserSteeringApplied` event is no longer published outside a run scope, where its `runId` field would have carried a task id.

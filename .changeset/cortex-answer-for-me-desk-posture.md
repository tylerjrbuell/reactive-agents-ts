---
"@reactive-agents/cortex": patch
---

A configured `approvalPolicy.answerForMe` (judge deadline `timeoutMs`, model, `minConfidence`, `allowedEffects`, `system1Only`) now reaches the framework's `.withApprovalPolicy()` on every build path instead of being dropped, so a configured judge deadline is honoured. Desk runs and `runs.start` that choose a Tool Posture now build the same gate chat does: the posture's `toolPolicy`, no approval gate under Read-only, and the read-only shell. A run that chooses no posture builds as before.

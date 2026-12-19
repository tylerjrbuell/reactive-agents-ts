---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

Add Train 4 Slice 4 persistent bot primitives: typed `BotLifecycleHooks` (`preWake`, `onStuck`, `onQuotaExhausted`, `onEscalate`) wired into tool policy, provider fallback, and run-exit paths; single-hop `BotSendService` (`question` / `handoff`, passive-only `status` that never wakes); and strict `AgentMessage` to user-role `LLMMessage` wakeup boundary validation and fencing.

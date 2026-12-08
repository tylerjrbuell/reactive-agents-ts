---
"@reactive-agents/reasoning": patch
---

The kernel's meta-tool config now accepts `findConfig` (`autoStoreThreshold`, `minRagScore`, `webFallback`) and `pulseConfig` (`includeBehavior`, `includeControllerDecisions`). The kernel registers `find` with `findConfig` and shapes the `pulse` response by `pulseConfig`, so values a builder sets reach the model-visible tool instead of being dropped. Unset fields keep today's behaviour.

---
"@reactive-agents/runtime": patch
---

`.withMetaTools({ findConfig, pulseConfig })` values now reach the kernel. `findConfig` is forwarded whole; `pulseConfig` forwards `includeBehavior` and `includeControllerDecisions`. `PulseConfig.useLLMRecommendation` and `FindConfig.preferredScope` are declared but still have no effect, and their JSDoc now says so.

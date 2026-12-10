---
"@reactive-agents/channels": patch
"@reactive-agents/runtime": patch
---

Forward `channelRoutes[].maxIterations` through `OpenSessionRequest` to `builder.withMaxIterations()` in `makeChannelAgentResolver`.

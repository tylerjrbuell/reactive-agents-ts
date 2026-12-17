---
"@reactive-agents/llm-provider": patch
---

Bedrock now places an explicit prompt-cache breakpoint on the last stable message, and Anthropic and Bedrock can cache the system block (#371).

- Bedrock InvokeModel requests (`complete`, `stream`, `completeStructured`) honor `CompletionRequest.stableMessageCount` the way the Anthropic adapter does: an explicit `cache_control` on the last block of the last stable message, in addition to the automatic top-level one. Before, Bedrock relied on the automatic breakpoint alone, which lands on the volatile tail (the cause of #355). Absent, 0 or `>= messages.length` leaves the body unchanged.
- New opt-in `LLMConfig.cacheSystemPrompt` (default off): puts an explicit breakpoint on the system block so iteration 1 of a repeat run can read the system prefix. It is off by default because a system prompt that changes between calls pays the 1.25x cache-write premium each time; no cache-lift claim is made. Unset leaves `system` a plain string, byte-for-byte.
- A `cache_control` already set on the stable target block is now kept, not overwritten.

---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

Add `cacheSystemPrompt` to `.withModel()` params, next to `cacheTtl`: `.withModel({ model, cacheSystemPrompt: true })`. It opts in to a prompt-cache breakpoint on the system prompt (Anthropic system block, Bedrock cache point) by setting `LLMConfig.cacheSystemPrompt`. It is off by default: when unset the wire request is unchanged, because the cache-write premium for a system prompt that changes between calls is unmeasured. The setting round-trips through `toConfig()` / `AgentConfig` as the top-level `cacheSystemPrompt` key. No new builder method was added.

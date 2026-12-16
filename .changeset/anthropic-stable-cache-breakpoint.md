---
"@reactive-agents/llm-provider": patch
---

Anthropic prompt caching now reads on agent loops, and an exhausted output budget is a typed error.

- `CompletionRequest.stableMessageCount` (new, optional) says how many leading messages are identical to the previous call. The Anthropic adapter (`complete`, `stream`, `completeStructured`) puts an explicit `cache_control` on the last content block of the last stable message, in addition to its automatic top-level one. The automatic breakpoint alone lands on the volatile tail the kernel rewrites every iteration, so the cache wrote the whole input each call and never read it (#355). Absent, 0 or `>= messages.length` leaves the request unchanged; other providers ignore the field.
- A `max_tokens` stop with no text and no tool call now fails with the new `LLMOutputBudgetExhaustedError` (`stopReason`, `maxTokens`, `outputTokens`) instead of a bare `LLMError`, on the Anthropic and Bedrock providers (#357). It is part of `LLMErrors`, is not retried and does not trigger provider failover. A refusal with no content stays an `LLMError`. Code that matched this failure on `_tag === "LLMError"` must match `"LLMOutputBudgetExhaustedError"`.

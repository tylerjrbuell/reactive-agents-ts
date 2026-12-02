---
"@reactive-agents/llm-provider": patch
---

Ollama: `completeStructured()` no longer fails to parse when the model reasons after thinking was switched off. Structured calls send `think: false` by default; a model that keeps thinking then puts its reasoning before the JSON, closed by a `</think>` tag. That leading block is now moved out of the content before the JSON is parsed, with the same detector `complete()` and `stream()` use, and its length is reported as the attempt's `thinkingChars`. A `</think>` inside a JSON string value is left alone.

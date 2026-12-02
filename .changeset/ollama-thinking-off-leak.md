---
"@reactive-agents/llm-provider": patch
---

Ollama: when a request turns thinking off (`thinking: false`) but the model reasons anyway, the reasoning no longer leaks into the answer. Some models keep thinking after `think: false`; Ollama then returns the reasoning at the start of the content, closed by a `</think>` tag, often with no opening tag. `complete()` and `stream()` now move that leading block to `thinking` (stream: `thinking_delta` events and `content_complete.thinking`), decided from the response text alone. A `</think>` inside a sentence is left alone. In `stream()` with thinking off, answer text is held until the leading block is ruled in or out (when no block is found, the text arrives at stream end).

New optional field `resolvedParams.thinkingSuppressed` (on `CompletionResponse` and the stream's `usage` event) reports what was observed: `true` when thinking was requested off and the response carried no reasoning, `false` when the model reasoned anyway, absent when thinking was not requested off or a response cut at the token cap showed no reasoning.

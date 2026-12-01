---
"@reactive-agents/llm-provider": patch
---

Stop, terminate and pause now cancel the model request, not only the fiber waiting for it. Before, an interrupted `complete()`, `stream()` or `completeStructured()` call on Anthropic, OpenAI (and the OpenAI-compatible Groq and xAI providers), Gemini or LiteLLM kept its HTTP request running to the end, and the provider billed every token it generated. Now the request is aborted when the call is interrupted. Measured with the real SDKs against a local server: the connection closes 1-5ms after the interrupt. A call that hits its timeout is cancelled the same way. Ollama already worked this way. Note that Gemini's SDK documents the abort as client-side: the connection closes, but Google may still bill tokens it generated before the abort.

---
"@reactive-agents/runtime": patch
---

A run on a hosted provider (`anthropic`, `openai`, `gemini`, `groq`, `xai`) with no API key now fails at run start, before any model call, with a typed `ProviderKeyMissingError`. `agent.run()` rejects with a one-line `AgentRunError` that carries the fix: set the environment variable (for example `ANTHROPIC_API_KEY`), or run `rax keys set <provider>` and build with `.withProvider("<provider>", { useStoredKey: true })`, or switch to provider `"ollama"`. `runStream()` ends with the same message. Before, the run reached the provider client and ended with an authentication error.

The environment is read when the run starts, so a key exported after `build()` counts. Nothing changes for `ollama`, `test`, `litellm` or `custom`, for a key passed to `.withProvider()` (inline or from the key store), for a custom `baseUrl`, for `.withReplayLLM()`, or for an agent with a fallback provider chain. `build()` still only warns about a missing key unless `.withStrictValidation()` is on. `ProviderKeyMissingError` is exported from `@reactive-agents/runtime` and has `provider` and `envVar` fields.

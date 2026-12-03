---
"@reactive-agents/runtime": patch
---

`build()` now names a provider it does not know. A typo such as `.withProvider("antropic")` (from JavaScript, a config file or a cast) used to pass build validation silently and run on the local Ollama provider, or fail with an Ollama connection error that never mentioned the name. Build validation now reports `Unknown provider "antropic". Did you mean "anthropic"?` with the list of known providers and the `.withProvider(...)` fix: a warning by default, a `BuildValidationError` failure under `.withStrictValidation()` (`.withLazyValidation()` keeps it a warning). Known names, `"custom"` and an agent whose LLM service is replaced with `.withReplayLLM()` are not flagged.

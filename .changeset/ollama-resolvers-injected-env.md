---
"@reactive-agents/llm-provider": patch
---

`resolveOllamaEndpoint(explicit?, env?)` and `resolveOllamaTarget({ ..., env? })` accept an optional environment (default `process.env`). When you pass one, the `OLLAMA_ENDPOINT` / `OLLAMA_HOST` / `OLLAMA_BASE` rungs and `OLLAMA_API_KEY` are read only from it, so ambient process state can no longer override a caller that injects its own env. `DEFAULT_OLLAMA_ENDPOINT` (`http://localhost:11434`) and the `OllamaEnv` type are now exported. Existing calls behave the same.

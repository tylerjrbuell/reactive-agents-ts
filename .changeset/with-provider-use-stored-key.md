---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

`.withProvider(provider, { useStoredKey: true })` uses the key saved in the per-user key store (`rax keys set`, or Cortex) when the provider's environment variable is unset.

- Off by default: without the option the builder never reads `~/.reactive-agents/keys`.
- Precedence: an explicit `apiKey` first, then the environment variable (for example `ANTHROPIC_API_KEY`), then the stored key. The store is read once, when `.withProvider()` runs.
- The key is never logged and never appears in `toConfig()` output. A store that cannot be read prints one builder notice naming the reason. A stored Ollama key is sent only to an https, non-loopback endpoint.
- The options type (the second argument of `.withProvider()`) is exported as `WithProviderOptions` from `@reactive-agents/runtime` and `reactive-agents`.

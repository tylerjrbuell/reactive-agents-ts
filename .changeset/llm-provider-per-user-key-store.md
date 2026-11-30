---
"@reactive-agents/llm-provider": minor
---

Per-user provider key store. `openProviderKeyStore()` keeps API keys in `~/.reactive-agents/keys/` (override with `REACTIVE_AGENTS_KEYS_DIR`), encrypted with AES-256-GCM: a `secret.key` plus `provider-keys.json`, where each entry is sealed with its provider id as AAD, so an entry moved to another provider fails to open. Both files are mode 0600 in a 0700 dir, and writes are atomic. The file format is the one Cortex already uses. Store methods return `Either` results with a tagged `ProviderKeyStoreError`. They never return a key, only a mask (`••••last4`).

`resolveProviderKey(provider, { env })` reads the environment first, then the store. When an env key is set, the result carries no key, so the adapter reads its env variable as before. A stored key is returned only when the env has none, as a non-enumerable `apiKey` that `JSON.stringify` and log formatters do not print. A stored Ollama key is sent only to an https endpoint that is not loopback. Nothing reads the store unless you call it: `.withProvider("openai", { apiKey: resolveProviderKey("openai").apiKey })`. For non-provider keys, such as web-search keys, use `resolveApiKey(id, envNames)`.

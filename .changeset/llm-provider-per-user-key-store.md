---
"@reactive-agents/llm-provider": minor
---

Per-user provider key store. `openProviderKeyStore()` keeps API keys in `~/.reactive-agents/keys/` (override with `REACTIVE_AGENTS_KEYS_DIR`), encrypted with AES-256-GCM: a `secret.key` plus `provider-keys.json`, where each entry is sealed with its provider id as AAD, so an entry moved to another provider fails to open. The file format is the one Cortex already uses. Store methods return `Either` results with a tagged `ProviderKeyStoreError`. They never return a key, only a mask (`••••last4`).

- Both files are mode 0600 in a 0700 dir (an existing dir with group/other bits is forced to `0700`), and must belong to the current user. A symlinked, FIFO or other non-regular file, or a symlinked store dir, is refused instead of followed. Files are opened with `O_NOFOLLOW`, and writes are atomic (fsynced before the rename).
- Concurrent writers (for example `rax keys set` while Cortex saves a key) do not lose a key: `set`, `remove` and `setPreferStored` re-read and write under a lock file (`provider-keys.lock`; a lock older than 10 s is treated as stale). Option `openProviderKeyStore({ lockTimeoutMs })` (default 5000 ms).
- An entry whose GCM auth tag is not 16 bytes or whose IV is not 12 bytes is unreadable.
- An id that looks like an API key (a known key prefix such as `sk-` with a long body, or a long alphanumeric run) is refused with `invalid-id` and is not echoed in the error, so a key typed in the id slot is never stored in clear.

`resolveProviderKey(provider, { env })` reads the environment first, then the store. When an env key is set, the result carries no key, so the adapter reads its env variable as before. A stored key is returned only when the env has none, as a non-enumerable `apiKey` that `JSON.stringify` and log formatters do not print. A stored Ollama key is sent only to an https endpoint that is not loopback. Nothing reads the store unless you call it: `.withProvider("openai", { apiKey: resolveProviderKey("openai").apiKey })`. For non-provider keys, such as web-search keys, use `resolveApiKey(id, envNames)`.

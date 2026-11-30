---
"@reactive-agents/llm-provider": patch
---

Security: harden the per-user provider key store (`~/.reactive-agents/keys`) and the Ollama key gate.

- The store refuses a symlinked, FIFO or other non-regular `secret.key` / `provider-keys.json` and a symlinked store dir, instead of following them. Files and the dir must belong to the current user. An existing store dir with group/other bits is forced to `0700`. Files are opened with `O_NOFOLLOW` and fsynced before the atomic rename.
- Concurrent writers (for example `rax keys set` while Cortex saves a key) no longer lose a key: `set`, `remove` and `setPreferStored` re-read and write under a lock file (`provider-keys.lock`; a lock older than 10 s is treated as stale). New option `openProviderKeyStore({ lockTimeoutMs })` (default 5000 ms).
- An entry whose GCM auth tag is not 16 bytes or whose IV is not 12 bytes is now unreadable. A truncated tag was previously accepted against fewer bytes.
- An id that looks like an API key (a known key prefix such as `sk-` with a long body, or a long alphanumeric run) is refused with `invalid-id` and is not echoed in the error. Before, a key typed in the id slot could be stored in clear as the entry id, or echoed in the error.
- The Ollama ambient/stored key gate now treats `0.0.0.0`, `::`, IPv4-mapped loopback (`::ffff:127.0.0.1`), `localhost.` and `*.localhost` as local, so the key is withheld from them.

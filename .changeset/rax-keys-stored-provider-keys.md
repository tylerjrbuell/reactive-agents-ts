---
"@reactive-agents/cli": minor
---

`rax run`, `rax serve` and `rax playground` now use a saved provider key when the provider's env variable (for example `ANTHROPIC_API_KEY`) is not set. The env variable still wins. Keys live in the per-user store `~/.reactive-agents/keys` (or `REACTIVE_AGENTS_KEYS_DIR`), the same store Cortex Settings writes, so a key saved once works in both.

New `rax keys` command:

- `rax keys set <provider>` saves a key read from piped stdin, else from a hidden prompt. The key is never accepted as an argument, so it stays out of shell history.
- `rax keys list` shows each provider's saved key (masked), whether the env variable or the saved key is in use, and when it was saved.
- `rax keys remove <provider>` deletes a saved key.
- `rax keys` never echoes an argument that looks like a key, for example a key pasted where the provider name goes.

The missing-key error of `rax run` and `rax serve` (exit 2) now names both fixes: `export <ENV>=<your-key>` and `rax keys set <provider>`. `rax serve` now checks for the key before starting instead of failing on the first request.

Fix: `rax run < task.txt` (stdin redirected from a file) read an empty task under Bun and exited 2; it now reads the file.

---
"@reactive-agents/cli": patch
---

Security: `rax` treats an agent file as untrusted input.

- **Your API key goes only where you send it.** `rax run --agent` and `rax serve --agent` no longer set `OLLAMA_ENDPOINT` or `LITELLM_BASE_URL` from the file's `llm_config.url` when a stored or env key would be sent there. They exit 2 and name the endpoint. Pass `--allow-file-endpoint` to accept it; `rax` then prints the endpoint on stderr. When no key would be sent, the file's endpoint is applied as before, and now `rax` prints a notice naming it.
- **Running a file's commands needs your trust.** Some files start local commands (stdio MCP servers), give the model a shell (`tools.terminal`), or read values from your environment. Before building such a file, `rax` lists each command, its arguments, and the env names it reads. On a terminal, it asks you to confirm. Without a terminal it exits 2 unless you pass `--trust-file`.
- **`--trust-file` still shows what it allows.** With `--trust-file`, `rax` prints each command, the shell grant, and the env names the file reads before it connects. A `$env` name that a field may not read is reported as refused, not as unset.
- **`rax serve` warns when it exposes tools.** If tools are on and the bind address is not loopback (`RA_A2A_HOST` / `RA_MCP_HOST`), `rax serve` prints a stderr warning naming the tools every token holder can use. Pass `--expose-tools` to silence it.
- **`rax serve --protocol mcp` on a wildcard bind** (`0.0.0.0`, `::`) now shows the first `RA_MCP_ALLOWED_HOSTS` entry in its banner and host config snippet. An allowed-hosts entry with a port now exits 2 with a clear message before the server starts.
- **`rax mcp login` no longer takes the client secret as an argument**, because arguments stay in shell history and are visible in `ps`. Set `RA_MCP_CLIENT_SECRET`, or pass `--client-secret-stdin` and pipe the secret in or type it at a hidden prompt. `--client-secret <value>` now exits 2 without echoing the value.
- **`rax cortex --data-dir <dir>` and `--migrate`** set the Cortex data directory (`REACTIVE_AGENTS_CORTEX_DIR`). With `--migrate`, Cortex first copies a legacy `./.cortex` into the per-user directory (`REACTIVE_AGENTS_CORTEX_MIGRATE=1`); the original is never deleted.
- **`rax keys` never echoes an argument that looks like a key**, for example a key pasted where the provider name goes.

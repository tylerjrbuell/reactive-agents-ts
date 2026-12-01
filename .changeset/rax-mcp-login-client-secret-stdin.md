---
"@reactive-agents/cli": minor
---

**Breaking:** `rax mcp login --client-secret <value>` is removed and now exits 2 without echoing the value, because arguments stay in shell history and are visible in `ps`. Migration: set `RA_MCP_CLIENT_SECRET`, or pass `--client-secret-stdin` and pipe the secret in (or type it at the hidden prompt).

`rax serve` now warns when it exposes tools: if tools are on and the bind address is not loopback (`RA_A2A_HOST` / `RA_MCP_HOST`), it prints a stderr warning naming the tools every token holder can use. Pass `--expose-tools` to silence it.

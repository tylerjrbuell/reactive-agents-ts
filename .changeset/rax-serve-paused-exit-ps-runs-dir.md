---
"@reactive-agents/cli": patch
---

`rax serve --with-tools` now enables the built-in tools (files, web, code), as `rax run --tools` does; it used to enable a tool service with no tools. `rax serve` follows `rax run`'s usage rules: an unknown option, a missing flag value, a bad `--provider` or a bad `--port` exits 2 (it used to exit 1 for a bad provider and ignore unknown options).

`rax run` exits 4 when a durable run pauses awaiting approval or input, so a supervisor can tell a paused run from a failed one (it used to exit 1). stderr names the `rax attach <runId>` command that resumes it.

`rax ps` and `rax attach` also find runs under `REACTIVE_AGENTS_RUNS_DIR` when it is set, the same `<dir>/<agentId>/runs.db` layout the runtime writes, as well as `~/.reactive-agents`.

The CLI no longer depends on `@modelcontextprotocol/sdk` (no code imported it).

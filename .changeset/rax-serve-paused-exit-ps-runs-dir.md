---
"@reactive-agents/cli": minor
---

**Breaking:** `rax` exit codes changed. A durable `rax run` that pauses awaiting approval or input exits 4 (was 1). `rax run` usage and config errors exit 2 (was 1), and unknown `rax run` flags are a usage error instead of being ignored. `rax serve` follows the same rules: an unknown option, a missing flag value, a bad `--provider` or a bad `--port` exits 2 (a bad provider exited 1, and unknown options were ignored). Migration: scripts and supervisors that match exit 1 should treat 2 as a usage error and 4 as a paused run.

A paused `rax run` names the `rax attach <runId>` command that resumes it on stderr.

`rax serve --with-tools` now enables the built-in tools (files, web, code), as `rax run --tools` does; it used to enable a tool service with no tools.

`rax ps` and `rax attach` also find runs under `REACTIVE_AGENTS_RUNS_DIR` when it is set, the same `<dir>/<agentId>/runs.db` layout the runtime writes, as well as `~/.reactive-agents`.

The CLI no longer depends on `@modelcontextprotocol/sdk` (no code imported it).

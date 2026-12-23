---
"@reactive-agents/tools": minor
---

`shell-execute` now declares a per-call `effectOf` backed by `classifyShellCommand`, so `ToolPolicyGate` postures see `read`, `write`, `destructive` or `unknown` for each shell command (`ls`/`git log`/`rg`/`jq` need no approval under `read-only`). Adds a read-only scoped shell preset that refuses any non-`read` command before execution, and an optional `ShellExecuteConfig.env` that passes explicit per-run variables to the child shell without widening the host-env allowlist (`PATH`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `BUN_OPTIONS`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `BASH_ENV`, `ENV`, `IFS` are stripped).

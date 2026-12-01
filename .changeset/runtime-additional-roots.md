---
"@reactive-agents/runtime": minor
---

`.withTools({ additionalRoots })` grants an agent directories besides its workspace. Each root is `{ path, access?: "read" | "read-write" }`; access defaults to `"read"`. File tools and `shell-execute` allow a path only inside the workspace or one of these roots. A write into a read-only root is refused, and the refusal names the writable roots. `~` and `~/dir` expand to the user's home. An entry with an empty path or another access value throws `ToolsOptionError`. Nothing is granted by default.

The option round-trips through `toConfig()`, `agentConfigToBuilder()`, `agentConfigToSource()` and Agent Spec (`tools.additionalRoots`). Each run records the resolved roots on `run-started.config.builder.tools.additionalRoots`, so a trace shows the run's file and shell scope.

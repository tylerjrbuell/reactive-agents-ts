---
"@reactive-agents/tools": minor
"@reactive-agents/runtime": minor
"@reactive-agents/cortex": minor
---

Opt-in classifier-driven shell: `ShellExecuteConfig.allowlistMode` (`"strict"` default, `"classifier"`), also settable as `tools.terminal.allowlistMode` in AgentConfig data.

In `"classifier"` mode `shell-execute` skips only the static program-name allow-list. The hard blocklist, shell-expansion check, secret-path and workspace-root confinement, and `readOnlyShell` stay active. Programs such as `bun`, `python3`, `gh`, `cargo` and `rax` then reach `classifyShellCommand` and the tool policy gate instead of a hard "not in the allowed commands list" denial. Strict stays the default and is unchanged; `readOnlyShellConfig` forces strict.

Cortex `Auto` and `Answer for me` use classifier mode: destructive and unknown commands pause for human approval (no silent refusal), read and workspace writes run without a prompt. `Edits only` keeps strict. Desk runs now get `CORTEX_RUN_TOKEN`/`CORTEX_URL` (revoked when the run ends) and the Settings verify command. `Answer for me` resolves a judgment backend with no paid key: Typesafe Jev, then local Ollama, then the session LLM, then the human approval card.

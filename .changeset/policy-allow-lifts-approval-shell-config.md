---
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

An explicit `ToolPolicyGate` allow (exact, glob or effect rule) now lifts a tool's static `requiresApproval`, so `edits-only` writes and `auto` workspace writes flow without prompts while destructive or unknown calls still pause. With no gate, behavior is unchanged. `tools.terminal` config also accepts `readOnlyShell` and `trustedCommands`; `terminal.env` stays a code-only option and never enters a recorded `AgentConfig`.

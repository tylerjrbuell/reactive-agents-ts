---
"@reactive-agents/runtime": patch
---

A `spawn-agent` / `spawn-agents` child spawned without a `tools` list now inherits its parent's tools, as the spawn tool's description already promised ("Default: all parent tools"). Before, such a child started with meta tools only: built-ins are opt-in per agent and the child had no opt-in, and parent tools that are neither built-in nor MCP (custom `.withTools({ tools })` tools, the `terminal` shell) were never handed to it. The child now gets exactly what the parent may use: the parent's `allowedTools` when set, otherwise its `builtins` opt-in plus its registered tools. Parent-only tools run through the parent's tool service, so the parent's shell command policy still applies. Meta tools, delegation tools (`spawn-agent`, `.withAgentTool` agents) and `request_user_input` are not inherited, and an explicit `tools` list on the spawn call still narrows the child as before.

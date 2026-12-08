---
"@reactive-agents/tools": minor
---

Two pure helpers for delegated sub-agents. `filterToolsByAccess(defs, "read-only")` keeps only tools positively declared read-only (an unannotated tool is excluded, never guessed; `"inherit"` keeps all). `buildSubAgentCharter({ parentName, parentTask, childTask, toolNames, access, steerable })` returns a short system-prompt block telling the child it is a delegate, that its answer returns to the parent as a tool result, which tools it holds, and to end with a `BLOCKED:` line and confidence. `SUB_AGENT_DIRECTIVE` is unchanged and stays the default.

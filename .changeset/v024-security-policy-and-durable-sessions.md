---
"@reactive-agents/core": minor
"@reactive-agents/runtime": minor
"@reactive-agents/reasoning": minor
"@reactive-agents/tools": minor
"@reactive-agents/cost": patch
"@reactive-agents/cortex": patch
---

Security boundaries, System-1 approval judge, and durable `ChatSession` continuation:

- **Fail-closed tool & approval boundaries:** wire `ToolPolicyGate` approval verdicts inside the kernel, add opt-in `answer-for-me` System-1 approval judge with deterministic red-line floor, fail closed on empty `allowedTools`, preserve sibling tool calls across approval pauses, and close P0 symlink confinement escapes.
- **Durable `ChatSession` & workspace trust:** back `ChatSession` continuation with `RunStore` DAG + `SessionSnapshot` (replacing flattened history), add one-time workspace trust gating for `.rax/mcp.json`, and surface the Chat Inspector Tool Surface tab.
- **Honesty guards:** reject unbacked tool claims, credited values from tools that never succeeded, and ungrounded identifiers (`groundedIds`) with one correction turn before returning a labelled partial result.

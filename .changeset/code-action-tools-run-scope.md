---
"@reactive-agents/reasoning": patch
---

Tools called from `code-action` generated code now run in the run's scope. Before, each sandbox tool call started on a fresh fiber, so file tools resolved paths against the process directory and saw no additional roots, whatever workspace the run was bound to. The call now runs with the run's fiber refs, the same way kernel tool calls do.

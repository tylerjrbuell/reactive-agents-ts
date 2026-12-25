---
"@reactive-agents/cortex": patch
---

Memory studio gains a "Clear all memory" button with a confirm that names the Autonomic and the fact and workflow counts. It calls the new `DELETE /api/memory/:agentId`, backed by `MemoryInspector.clearAll`.

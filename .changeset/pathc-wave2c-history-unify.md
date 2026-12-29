---
"@reactive-agents/runtime": patch
"@reactive-agents/reasoning": patch
---

Chat history is no longer flattened into the task as `--- Conversation history ---` text. `run()`, `runStream()`, chat, session and gateway turns seed prior turns as structured session messages, keeping the request prefix byte-stable and stopping prior turns from leaking requirements into the run contract. plan-execute, tree-of-thought, adaptive, reflexion and code-action now forward the structured history seed. `ResolvedRunTaskInput` no longer carries `currentTurn`.

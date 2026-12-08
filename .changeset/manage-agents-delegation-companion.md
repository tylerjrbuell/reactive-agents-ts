---
"@reactive-agents/reasoning": patch
---

`manage-agents` now stays on the model's tool list whenever a spawn tool (`spawn-agent`, `spawn-agents` or a `.withAgentTool` agent tool) is on it. Before, the tool-surface prune (classifier, lazy disclosure, discover mode, the tool allocator and plan-execute step hints) kept `spawn-agent` but dropped `manage-agents`, so a model told to call `manage-agents` with action `await` could not see it. The rule lives in one place, `delegationCompanion` in `resolveToolSurface`, and honors the deny-list and a non-empty `allowedTools`. `spawn-agents` is now exempt from the repetition guard like `spawn-agent`.

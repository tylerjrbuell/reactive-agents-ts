---
"@reactive-agents/reasoning": patch
---

Fix Wave 5 Reality Suite top-3 kernel root causes (RC-1, RC-2, RC-3):
- Exempt read-only, lookup, and meta-tools (`recall`, `file-read`, `find`, `brief`, `discover-tools`, `activate-skill`, `web-search`, `http-get`, `pulse`, and non-`final-answer` meta-tools) from the required-tool single-call-per-turn exploratory throttle while preserving strict dependency mode, exit gates, and mutating-tool throttling.
- Preserve the run's base `systemPrompt` across terminal synthesis exchanges and inject terse tool-first trailing recovery guidance on thinking-runaway recovery when active tools exist and zero tool calls have been emitted.
- Redirect repeated `spawn-agents` / `spawn-agent` calls in `duplicate_guard` to `manage-agents(action: "continue")` (including already-spawned agent IDs when available) whenever `manage-agents` is present in the active tool surface.

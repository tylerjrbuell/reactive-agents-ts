---
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
"@reactive-agents/cortex": patch
---

Fix subagent in-place continuation, MCP live tool admission, conditional `requiredTools` fallback, and `http-get` HTML CSS stripping:

- **In-place subagent continuation (`@reactive-agents/runtime`, `@reactive-agents/cortex`)**: `manage-agents action="continue"` reuses the existing logical subagent ID in place (`failed`/`completed` → `running` → `completed`/`failed`) with cumulative tokens, attempt history, deduplicated `"Continuing prior sub-agent task: "` prefix, and bounded continuation history. Cortex updates the existing `Agents` popover row, top sub-agent pill strip, and `SubAgentSessionSheet` in place (defensively collapsing `continuedFrom` lineage).
- **Subagent `load_mcp_server` admission & `mcp.list` truthfulness (`@reactive-agents/runtime`, `@reactive-agents/reasoning`, `@reactive-agents/cortex`)**: Subagents calling `load_mcp_server` dynamically admit permitted proxy handlers onto the child `ToolService` (respecting monotonic `child ⊆ parent` authority), unwrap nested tool-result JSON envelopes in `allowed-tools-match`, preserve sibling tools from the same MCP server during relevance filtering, and report `connected: true` in `cortex(op="mcp.list")` right after `load_mcp_server` succeeds live.
- **Conditional/fallback `requiredTools` & continuation strategy reset (`@reactive-agents/runtime`, `@reactive-agents/reasoning`)**: Never auto-promote relevance-filtered or conditional/fallback/negated-prose tools into hard `requiredTools`, reset/re-evaluate on `continue`, and stop blocking fallback tools or overriding grounded final answers to `failure` when a non-caller-explicit required tool fails with an upstream/external error.
- **Calibrated subagent defaults & cleaner HTML/handoff payloads (`@reactive-agents/runtime`, `@reactive-agents/reasoning`, `@reactive-agents/tools`)**: Calibrate default dynamic subagent `maxIterations` from `4` to `8` (bounded by explicit/parent cap), preserve concise 1.5–2KB handoff summaries without mid-word clipping, and strip `<style>`/`<script>` blocks during `http-get` HTML extraction/compression.

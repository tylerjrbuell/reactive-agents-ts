---
"@reactive-agents/reasoning": patch
---

Fix six live-trace kernel root-cause defects (Item 289):
- Grant a one-shot `PreApprovedToolCallGrant` for detach-mode resumed approved tool calls so `ToolService.execute` does not fail closed without a `ToolApprovalGate` (B1).
- Honor explicit `allocator.focused` tools (intersected with `allowedTools` and `forbiddenTools`) under `disclosure: "discover"` so lean core tools stay visible on iteration 0 while third-party MCP tools remain hidden behind `discover-tools` (B2).
- Truncate long parameter enum lists in recovery schema hints (`(+N more)`) and guard against empty parameter joins (`; …`) (B3b).
- Narrow `decideGiveUpGate` so truthful negative answers to direct capability/availability questions (or `discover-tools` confirmed absence) stay `completed` while task-execution give-ups remain caught (B4).
- Prevent `<think>`-only monologue and reasoning preambles from leaking into LLM observation fact extraction, falling back to the deterministic compressed preview (B5).
- Support `<server>/*` prefix globs in `allowedTools` and dynamically admit tools from MCP servers successfully loaded mid-run via `load_mcp_server`, keeping `resolveToolSurface` (`visible`/`callable`) and `evaluateToolPolicy` in agreement (B6).

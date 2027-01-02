---
"@reactive-agents/llm-provider": patch
"@reactive-agents/memory": patch
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

Fix frontier model tool calling, delegation, read-only MCP admission, post-turn latency, and durable background auto-join:

- OpenAI `gpt-5.6-*` models send `reasoning_effort: "none"` on Chat Completions when function tools are attached, avoiding HTTP 400 errors.
- `discover-tools` satisfies `requiredTools` on successful execution without looping, and surfaces `load_mcp_server` + matching lazy server names for MCP queries.
- Turn-0 tool surface promotes `spawn-agents` (plus `manage-agents`/`spawn-agent` within budget) on explicit worker/sub-agent delegation prompts while staying within the Turn-0 tool cap.
- `read-only` sub-agents admit provably read-only MCP tools (by `readOnlyHint: true` or read-only tool verbs, while strictly blocking mutating/destructive tools), and `load_mcp_server` truthfully reports only policy-admitted tools.
- Memory extraction and debrief utility LLM calls pass `purpose: "extract"`, `thinking: false`, and `maxTokens <= 512`, eliminating synchronous 13–42s post-turn blocking latency on Ollama/local runs and preventing contradictory `"task failed"` debrief summaries on succeeded runs.
- `spawn-agents` and `spawn-agent` validate non-empty `task` and within-batch duplicate names upfront before spawning any child (0 ghost children).
- `shell-execute` keeps blocking unquoted `&` while returning a URL/path quoting hint when `&` appears inside a URL/query string.
- `background_auto_join` appends settled child reports durably into conversation history (`durableReport`) so they persist across follow-up tool turns, and surfaces concise `error` / `terminatedBy` reasons in both `background_auto_join` and `manage-agents(action: "list")`.

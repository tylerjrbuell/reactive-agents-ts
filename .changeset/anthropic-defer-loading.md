---
"@reactive-agents/llm-provider": patch
---

Anthropic can now advertise tools with deferred loading, so lazy MCP tools cost no schema tokens until the model finds them (#326).

- New optional `ToolDefinition.deferLoading`. The Anthropic adapter sends `defer_loading: true` on a tool only when it is exactly `true`, on both `complete()` and `stream()`. Requests with no deferred tools serialize byte-for-byte as before. Other providers, including Bedrock, ignore the field.
- `tool_reference` blocks in a response (top level or inside a tool-search result) are read as pointers to tools to load: their `<server>/<tool>` names appear on the new optional `CompletionResponse.toolReferences` and on `content_complete.toolReferences` for streams, and never become tool calls. Responses without them are unchanged.

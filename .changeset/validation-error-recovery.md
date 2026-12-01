---
"@reactive-agents/reasoning": patch
---

Tool argument errors are easier to recover from. When a tool or its MCP server rejects a call's arguments, the error the model sees now lists that tool's parameters: names, types, required markers, enum values, and the shape of array items and nested objects, capped at 600 characters. The old hint said "Review the expected parameters above" and showed none. Also, when the same call fails validation twice, the harness now asks the model to fix the arguments and call the same tool again. Before, it could suggest a different tool with a similar name, such as `notion-update-page` after a failed `notion-create-pages` call. Other repeated failures still get the alternate-tool suggestion.

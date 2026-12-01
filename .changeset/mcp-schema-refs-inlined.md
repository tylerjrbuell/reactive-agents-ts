---
"@reactive-agents/tools": patch
---

MCP tools whose `inputSchema` points into its root `$defs` or `definitions` with `$ref` now get a complete, self-contained schema for each parameter. Each parameter's schema is copied out on its own, so the root definitions never reached the model, and a `"#/$defs/X"` reference on the wire pointed at nothing. Four Notion tools were affected (`notion-update-data-source`, `notion-query-data-sources`, `notion-query-meeting-notes`, `notion-query-sessions`).

Each referenced definition, and each large repeated `anyOf`/`oneOf` branch, is now shown in full at its first occurrence in a parameter. Every later occurrence is a stand-in: its type plus a description that says where the full shape is. Wire schemas therefore stay close to the size the server lists. A recursive definition becomes a stand-in where it repeats, and a reference that resolves to nothing is dropped. No `$ref` or `$defs` reaches the provider, so the schemas also work on Gemini. A parameter that is only a `$ref` now gets the definition's type for validation.

A tool whose parameter schemas still exceed 16,000 JSON characters (about 4k tokens) is cut from its deepest level up until it fits. Of 77 Notion tools, only `notion-query-data-sources` is affected. Validation still uses the full shape.

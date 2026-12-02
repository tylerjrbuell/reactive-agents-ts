---
"@reactive-agents/reasoning": patch
---

The recovery hint on a rejected tool call now shows the schema at the argument path the error names. When a tool or MCP server rejects arguments at a nested path such as `pages.0.properties.Name`, the hint starts with "At pages.0.properties.Name the tool expects: ..." followed by the value type at that path, rendered from the tool's own schema at any depth, including unions, array items and open-map (`additionalProperties`) value types. Before, the hint showed only the parameter list, cut off two levels down, so an open map showed as `properties: object`. The parameter list stays bounded: when it is too long, parameters the error does not name are dropped as whole entries first, and the text is never cut mid-word. The text-path `executeToolCall` now passes the tool's schema to the hint too. Errors that already say how to fix the call still get no hint.

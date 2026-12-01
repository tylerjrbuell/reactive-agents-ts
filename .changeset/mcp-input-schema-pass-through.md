---
"@reactive-agents/tools": patch
---

MCP tools now keep each parameter's full input schema. Before, only a parameter's name, type, description and required flag were registered. As a result, an array parameter's items reached the model as strings. For example, Notion's `notion-create-pages` `pages` was shown as `string[]`, so models sent `["title"]`. A provider that validates schemas also rejected the correct `[{...}]` ("expected string, but got object"). Now the model sees each parameter's JSON Schema as the server declared it. That includes array item objects, nested properties, `enum`, `anyOf`/`oneOf` and defaults. The input validator rejects a non-object element in an array of objects and names the item index. It no longer type-checks a parameter that accepts several types. The converter is exported as `mcpInputSchemaToParameters`, and `ToolParameter` has a new optional `jsonSchema` field.

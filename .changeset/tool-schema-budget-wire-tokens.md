---
"@reactive-agents/reasoning": patch
---

With many MCP tools, the tool surface now offers the tools a task needs. Four fixes, measured on a 42-tool fixture (40 real Notion MCP schemas plus two `defineTool` data tools):

- The index-mode tool-schema budget (25% of the input window) is billed in what ships: each tool's wire entry for the active profile, in tokens from the shared estimator. It was billed in the kernel schema JSON, which is about 6.5 times larger than the compact wire, so the budget shipped about 5% of the window and hid `notion-create-pages` on the first turn. `toolSchemaBudgetChars` is replaced by `toolSchemaBudgetTokens`.
- Inside the budget, tools are added by keyword relevance rank (`rankToolsByRelevance`), not catalog order. A large relevant tool is never passed over for smaller, unrelated ones.
- A slug word that repeats the MCP server name (`notion` in `notion/notion-search`) no longer counts as keyword evidence. Before, a task that mentioned Notion marked all 40 Notion tools relevant. Plurals now match singulars (`pages` matches "page").
- The agent's own tools (`defineTool` tools and builtins) are listed before MCP tools and always ship over the budget. The head-truncation guard drops tools from the end of the list, so before this fix a tight window dropped the agent's data tools and kept the MCP tools. In the bench, qwen3:4b then wrote invented prices.

The tool index also no longer promotes a hidden harness tool (such as `recall` before anything is stored) onto the native function-calling wire.

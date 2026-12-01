---
"@reactive-agents/cortex": minor
---

Custom toolsets. Create, edit and delete named toolsets (a name plus tools, built-in toolsets and MCP servers) in Lab > Tools > Toolsets. They appear beside the built-in toolsets in the chat `/tools` menu, the Builder Tools section and a saved prompt's tools. Picking one stores its name and Cortex expands it to the real tools and MCP servers when a run or chat is built, so editing a toolset updates everything that uses it. Built-in toolset and tool names cannot be reused; toolsets do not nest; agent export writes the real tool names.

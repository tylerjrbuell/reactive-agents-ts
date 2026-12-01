---
"@reactive-agents/cortex": minor
---

A saved prompt can bring tools. In Lab · Prompts, **Tools this prompt brings** attaches toolsets, built-in tools and MCP servers to a prompt (stored in a new `attachments_json` column on `cortex_prompts`, added in place; `GET/POST/PATCH /api/prompts` carry `attachments: { tools, mcpServerIds }`, and a PATCH that omits it keeps what is stored). Picking the prompt from the library in the chat composer, the Beacon prompt bar or the Lab task field adds those tools to the agent config in hand: a union that never removes a tool you selected, with a toast naming what was added and an Undo. Tools on a switched-off MCP server are skipped and named.

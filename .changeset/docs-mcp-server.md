---
"@reactive-agents/docs-mcp": minor
---

New package `@reactive-agents/docs-mcp`: a stdio MCP server (`reactive-agents-docs-mcp` bin) that gives coding agents the Reactive Agents docs, consumer skills and runnable examples for this exact version, offline. The content is bundled into the package at build time, so it matches the installed framework version and the server makes no network calls. Tools: `search_docs` (ranked keyword search with snippets and docs URLs), `get_doc` (a whole page or one section), `list_skills`, `get_skill`, `list_examples`, `get_example`, `version`. Docs pages and skills are also MCP resources. Add it to Claude Code with `claude mcp add reactive-agents-docs -- npx -y @reactive-agents/docs-mcp`.

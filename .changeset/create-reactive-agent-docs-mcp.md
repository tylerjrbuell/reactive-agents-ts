---
"create-reactive-agent": minor
---

New projects (from `create-reactive-agent` and `rax init`) include a `.mcp.json` that registers the `reactive-agents-docs` MCP server (`npx -y @reactive-agents/docs-mcp@<the project's reactive-agents range>`), so coding agents such as Claude Code can search the docs, skills and examples for the installed framework version, offline. The generated `AGENTS.md` tells coding agents to use its `search_docs` and `get_doc` tools before writing framework code.

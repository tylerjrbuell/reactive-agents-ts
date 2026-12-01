---
"@reactive-agents/cortex": minor
---

Custom toolsets, saved prompts, the Builder and the chat Tools section can pick individual MCP tools, not only a whole server. One shared, searchable, per-server tool picker (select all or clear in view, "3 of 77" counts, descriptions and read-only hints) replaces the flat chips. A toolset that names `server/tool` members connects the server and exposes only those tools; whole-server selection is unchanged. Toolsets now hold up to 250 entries (over the cap is rejected, not truncated), warn on chosen tools a server's cached list lacks, and keep tools of a switched-off server marked unavailable.

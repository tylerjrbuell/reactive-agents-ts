---
"@reactive-agents/cortex": minor
---

Four Cortex follow-ups.

- The chat inspector's Context tab shows the same "memories claiming tool access were ignored" note as the run view. The chat server counts the memories recall ignored per run and stores the count on the turn.
- A run that exists only as a trace file now shows its iteration and token totals, counted from the trace with the framework's own `traceStats`.
- A plain chat can grant extra directories: `/directories` in the Config list, and a quick-bar chip once one is set. The dialog reuses the Lab's Extra directories editor and its checks (absolute or `~/` paths, no repeats, read only unless you allow writes). A chat bound to a saved agent shows that agent's directories read only.
- A credential in a URL path (an MCP server at `https://host/v1/sk-abc123/mcp`, a webhook's last segment) no longer leaves Cortex in an agent code export, an agent file export, a chat's JSON export or a saved prompt snapshot. It becomes the placeholder `{{secret.URL_SECRET}}`, and the export lists where to set the real value.

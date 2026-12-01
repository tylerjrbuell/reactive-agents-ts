---
"@reactive-agents/cortex": minor
---

Cortex has global variables. Define a value once under Lab > Variables and use it as `{{name}}` in any agent field, saved prompt, run or gateway agent without declaring it per agent. One resolver fills tokens in this order: a value supplied at run time, the agent's own variable default, a global variable, a built-in (`{{date}}`, `{{time}}`, `{{datetime}}`, `{{weekday}}`, `{{timezone}}`, `{{workspace}}`, `{{agentName}}`), then unresolved. Secret globals (`{{secret.NAME}}`) are sealed in the per-user key store, write-only through the API, kept as placeholders in stored runs, exports and Rerun snapshots, substituted only in MCP server settings when an agent is built, and scrubbed from stored and streamed run events. The agent builder, run dialog and prompt picker skip names a global already satisfies.

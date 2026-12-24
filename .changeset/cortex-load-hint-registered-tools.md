---
"@reactive-agents/cortex": patch
---

Cortex chat: the `load_mcp_server` result, its tool description and the lazy MCP catalog line now name `discover-tools` only when tool disclosure is `discover` (where it is registered). Under the default `auto` disclosure they tell the model to call the loaded `<server>/<tool>` by name, so a run no longer stalls calling an unregistered `discover-tools`.

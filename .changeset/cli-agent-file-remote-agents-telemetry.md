---
"@reactive-agents/cli": patch
---

`rax run --agent` and `rax serve --agent` now say when an agent file's telemetry or Cortex URL was left out: one stderr line per dropped setting (`reactiveIntelligence.telemetry`, `observability.cortex`), with how to keep it. `--trust-file` keeps them and lists them with the other trusted items before anything connects. A file's remote agent tools (`agentTools[].remoteUrl`) now need trust too, like stdio MCP servers: each is listed with its URL, and off a terminal without `--trust-file` the command exits 2.

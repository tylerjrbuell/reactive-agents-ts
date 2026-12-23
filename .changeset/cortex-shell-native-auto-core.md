---
"@reactive-agents/cortex": minor
---

Cortex Auto and Answer-for-me now run a lean coding core with the classified shell and workspace writes; Read-only gets the read-only scoped shell.

Each chat turn and gateway fire mints a posture-scoped `CORTEX_RUN_TOKEN` plus `CORTEX_URL` for its shell and revokes it when the run ends. Settings adds an operator-only verify command (for example `bun test`) that feeds the harness exit gate.

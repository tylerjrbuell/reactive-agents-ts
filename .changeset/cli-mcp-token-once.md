---
"@reactive-agents/cli": patch
---

`rax serve --protocol mcp --steering --allow-unauthenticated-steering` now starts over HTTP without `RA_MCP_TOKEN`. The flag reaches the runtime as `allowUnauthenticatedSteering`, which the runtime requires since it refuses an open steering endpoint by default; before, the CLI accepted the flag and the runtime then threw `McpServerConfigError`. `RA_MCP_TOKEN` is read in one place, so the steering refusal, the server token and the host config snippet agree (an empty value counts as unset).

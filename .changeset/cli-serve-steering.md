---
"@reactive-agents/cli": minor
---

`rax serve --protocol mcp --steering` lists the opt-in `steer_run` tool (off by default). Over HTTP it needs `RA_MCP_TOKEN`, else it exits 2 with a usage error, because the runtime does no authentication and an open endpoint would let any caller steer any live run it knows the id of; `--allow-unauthenticated-steering` accepts that risk explicitly. stdio needs no token.

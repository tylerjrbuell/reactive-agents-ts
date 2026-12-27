---
"@reactive-agents/core": minor
"@reactive-agents/cli": minor
"@reactive-agents/cortex": minor
---

Add one-time `"Trust this workspace?"` prompt (Item 355) backed by canonicalized `TrustGrantStore` (`workspaceRoot` scoping) with a hard session-only `$HOME` safety guard, `.rax/mcp.json` gating, `rax trust workspace list|add|revoke` CLI parity, Cortex `WorkspaceTrustModal` + Settings `Trusted Workspaces` management, and the Chat Inspector `Tool Surface` tab (`#653`) showing live and pre-run effective tool surfaces with MCP annotations and governing trust rules.

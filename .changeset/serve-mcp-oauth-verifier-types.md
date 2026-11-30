---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

`OAuthTokenVerifier` and `AuthInfo` are now exported from `@reactive-agents/runtime` and `reactive-agents` beside `McpOAuthOptions`, so a custom `serveMCP({ oauth: { verifier } })` needs one import instead of a second one from `@reactive-agents/mcp-server`.

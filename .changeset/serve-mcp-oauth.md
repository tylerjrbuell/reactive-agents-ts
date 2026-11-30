---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

`agent.serveMCP({ oauth })` serves the agent as an OAuth 2.1 resource server over HTTP. Pass `McpOAuthOptions` (`resource`, `authorizationServers`, and `jwksUri` or a custom `verifier`): requests need an access token minted for `resource`, and unauthenticated requests get 401 with an RFC 9728 `resource_metadata` challenge. The access token never reaches the agent. `oauth` and `token` are mutually exclusive; passing both rejects with `McpServerConfigError`. `McpOAuthOptions` is exported from `@reactive-agents/runtime` and `reactive-agents`.

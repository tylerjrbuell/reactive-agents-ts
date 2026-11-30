---
"@reactive-agents/mcp-server": patch
---

Security hardening for agents served over MCP:

- **Bounded work.** A JSON-RPC batch with more than one `tools/call` gets 400 before any agent run starts. Before, one POST could start one run per call. The new `maxConcurrentRuns` option (default 4) caps agent runs in flight across all requests. A call past the limit gets the tool error "Server busy: too many agent runs in progress. Retry later." and does not run.
- **No error echo.** If the executor throws, the caller sees only "Agent run failed". The error goes to the new `onError` option, which defaults to one line on stderr. 403 responses no longer repeat the rejected `Host` or `Origin` value, and an unknown tool name is not echoed back.
- **Token expiry for custom verifiers.** If an `oauth.verifier` result has no `expiresAt`, the request now gets 401. Set `oauth.allowTokensWithoutExpiry: true` only if your verifier already rejects expired tokens.
- **Opt-in RFC 9068 type check.** `oauth.requireAccessTokenType: true` makes the JWT path require header `typ: "at+jwt"`.
- **`allowedHosts` normalization.** Entries are lowercased, and bare IPv6 addresses get brackets, so `"LocalHost"` and `"::1"` now match. An entry with a port is refused at startup.

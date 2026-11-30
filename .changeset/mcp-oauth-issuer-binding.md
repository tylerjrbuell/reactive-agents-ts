---
"@reactive-agents/tools": patch
---

Security: the MCP OAuth client now sends credentials only to the authorization server it is bound to.

- A login or connect binds to one authorization server: the configured `expectedIssuer` (new on `authorization_code` configs and `mcpLogin`), or else the first discovery. An MCP server that switches authorization servers between the browser redirect and the code exchange gets a typed `McpIssuerMismatchError`, and the code, PKCE verifier and client secret are not sent. A statically configured client (`clientId` + `clientSecret`) is issuer-stamped, so the SDK presents its secret only to that server.
- `mcpLogout` revokes only at the authorization server the stored login is stamped with. It does not follow redirects. A switched server, or a record without a stamp, gives the new `revocation: "issuer-mismatch"` outcome. Local credentials are still deleted.
- OAuth discovery and token requests go through a guarded fetch (typed `McpAuthFetchRefusedError`). It refuses cloud-metadata, link-local and private IP targets and plaintext non-loopback URLs. A loopback target is allowed only when the MCP endpoint is itself loopback. Redirects are never followed by the underlying fetch. Hostnames are not resolved, so the guard checks IP literals and known metadata names only.
- `isHttpsOrLoopback` returns `false` for a string that is not a URL, and `http://[::1]` counts as loopback.
- A failed connect's `MCPConnectionError.cause` chain (messages and stacks) is redacted the same way as its message.

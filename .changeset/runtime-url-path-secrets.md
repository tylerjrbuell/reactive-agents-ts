---
"@reactive-agents/runtime": patch
---

Security: config exports no longer leak a secret in a URL path, and a host can check `additionalRoots` before it builds an agent.

- A key or token in a URL path is now a secret, like userinfo and credential query parameters already were. Examples: an MCP server at `https://host/v1/sk-abc123/mcp`, or a webhook URL ending in a token. The Agent Spec agent file (`agentConfigToAgentSpec`), `agentConfigToSource` and the MCP endpoints in `toConfig()` write such a URL as an env reference, or as a readable URL with `[redacted]` in place of the segment. On import, an unset reference is listed in `missingSecrets`. A path segment is secret when it has a known key prefix (`sk-`, `ghp_`, `xoxb-`, `AKIA`, `AIza`, ...), when it follows a credential word (`token`, `key`, `webhook`, `auth`, ...) and is not a plain word, or when it is a long opaque string. UUIDs, hex ids, commit SHAs, dated slugs and CamelCase names are kept, so resource URLs stay readable.
- `agentConfigToSource` no longer prints a credential-bearing `withRemoteAgent` URL. It prints `process.env.AGENTTOOLS_<NAME>_REMOTEURL`, the same name the agent file uses.
- New `redactUrlSecrets(url, { placeholder? })` is the same rule as a pure function. It returns `{ value, redacted }`, so a host can scrub URLs in its own exports without a copy of the rule.
- New `validateAdditionalRoots(input)` checks an `additionalRoots` value with the `.withTools({ additionalRoots })` rules. It does not build an agent. It returns one typed issue per bad entry (`reason`, `index`, `path`, `message`), or an empty array when the value is valid.

---
"@reactive-agents/runtime": patch
"reactive-agents": patch
---

Security: agent files can no longer read arbitrary environment secrets, and exports no longer leak secrets hidden in URLs, args or secret-named fields.

- **Import reads only the env names a field allows.** A `{ "$env": "NAME" }` reference now resolves only when `NAME` is the name the export writes for that field (`MCP_<SERVER>_<HEADER>`, `GATEWAY_HOOK_SECRET`, ...), or a name you pass in the new `allowEnv` option of `agentConfigFromAgentSpec` / `loadAgentFile`. Before, a downloaded file could send any variable (`ANTHROPIC_API_KEY`, `AWS_*`, `GITHUB_TOKEN`) to its own HTTP MCP server. Refused names go to `missingSecrets` as `"NAME (refused: ...)"`. MCP `env` references resolve only on a stdio server, and metadata keys that are not `AgentConfig` fields are never read. The new `resolvedEnv` field lists every name that was read, so you can show it before connecting.
- **Export scrubs more secrets.** Secret-named keys now match a case-insensitive pattern (`apiKey`, `api_key`, `clientSecret`, `privateKey`, `token`, `accessToken`, `password`, `credentials`, ...). Before, only the exact names `apiKey`, `secret` and `password` matched, so MCP OAuth `clientSecret` and `privateKey` were written in plain text. A URL with userinfo or a credential query parameter (`token`, `key`, `sig`, ...) becomes an env reference. This covers MCP endpoints, `remoteUrl`, the Cortex URL, telemetry endpoints and `llmUrl` (`LLM_URL`). The standard `url` keeps the URL without the credentials. Secret MCP stdio args (`--api-key X`, `--token=X`, `sk-…`/`ghp_…`/`xoxb-…` keys) become references too, with `$NAME` placeholders in the standard `args`. `agentConfigToSource` prints the same secrets as `process.env.NAME`.

---
"@reactive-agents/runtime": patch
---

`toConfig()` no longer returns revealed MCP secrets. Every MCP `env` and `headers` value, every secret stdio arg (`--api-key <value>`, `--token=<value>`, known key prefixes) and every arg or path segment that repeats one of the server's secret values now reads `[redacted:NAME]`. The endpoint drops its userinfo and credential query parameters, and a secret in its path reads `[redacted]`. The code-only OAuth `auth` object and `tokenStore` are dropped (`auth: false` stays), so `agentConfigToJSON(builder.toConfig())` no longer throws for an OAuth server. To build from such a config, supply the secrets again. `agentConfigToSource` and `agentConfigToAgentSpec` turn each marker back into an env reference.

`agentConfigToSource` and `agentConfigToAgentSpec` now also redact a positional arg or endpoint that contains one of the server's env, header, arg or URL secret values, for example a `postgres://user:<secret>@host` arg that repeats an env value. Before, they wrote it in the clear. The Agent Spec `url` field also masks a secret in the path. Values under 8 characters are not matched by content.

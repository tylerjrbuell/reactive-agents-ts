---
type: audit
status: fixes-in-progress
created: 2026-11-30
tags: [audit, security, v0.20, mcp, oauth, keys, agent-file, cortex]
---

# Security audit: network and key features before v0.20.0

**Scope:** everything since v0.19.1 that opens a network surface or handles secrets: the MCP OAuth client (tools, `rax mcp`, Cortex sign-in), agents served as MCP servers (`@reactive-agents/mcp-server`, `secureServe` authenticate, `serveMCP`, `rax serve --protocol mcp`), the per-user key store (`llm-provider`, `rax keys`, Cortex migration), agent-file import and export, and Cortex routes changed since v0.19.1.

**Method:** four read-only reviews (client, server, keys and agent files, Cortex network plus dependencies). Live probes ran on 127.0.0.1 only. Standards checked: MCP 2026-07-28 authorization rules, OAuth 2.1 / RFC 9700, RFC 8707, 9207, 9728 and 9068. The parent verified every high and medium finding in code before dispatching a fix. Every fix needs a test that fails without it; each fixing warden proved that by removing the fix and watching its test fail (exceptions noted).

## Findings

| id | sev | area | finding | owner | status |
|---|---|---|---|---|---|
| S2 | high | agent file | `$env` markers resolve any environment name. A downloaded file can send `ANTHROPIC_API_KEY`, `GITHUB_TOKEN` or any other secret as an MCP header to an attacker host | runtime | fixed `8d94578d3` (names bound to field position or `allowEnv`; `resolvedEnv` reported; residual: a file can still read `MCP_<server>_*` names, shown in `resolvedEnv` and gated by `rax --trust-file`) |
| S1 | high | agent file / rax | the file's `llm_config.url` sets the Ollama or LiteLLM endpoint before keys resolve, so stored or env keys go to the file's host | dx | fixed `08f84f8cb` (exit 2 unless `--allow-file-endpoint` when a key would reach the file's host) |
| S3 | high | agent file / rax | stdio MCP `command` from a file runs with no warning (code execution from a downloaded file) | dx | fixed `08f84f8cb` (`--trust-file` or TTY yes; also `tools.terminal` and env reads); `.rax/mcp.json` and `--mcp-config` gated in `0655ebb40` |
| C1 | high | export | MCP OAuth `clientSecret` and `privateKey` exported in plaintext (Cortex agent-file and code export) | runtime | fixed `8d94578d3` |
| F1c | medium | MCP client | static client info has no issuer stamp; a server that swaps authorization servers mid-flow receives the code, PKCE verifier and client secret (GHSA-6qxp-vccf-f47h class) | tools | fixed `0d13a90c2` (issuer stamp + wrapper binding + `expectedIssuer`; SDK ≥1.31 pin test) |
| F2c | medium | MCP client | logout revocation posts the refresh token and client secret to whatever authorization server the MCP server names now | tools | fixed `0d13a90c2` (revokes only at the stamped issuer; unstamped logins sign out locally, fail closed) |
| F1s | medium | MCP server | a 100-call JSON-RPC batch starts 100 agent runs, and runs continue after disconnect; no concurrency cap | mcp-server (+ runtime signal) | server fixed `c17b72465` (batch with >1 call rejected, `maxConcurrentRuns` default 4); runtime `6ee0ff161` (caller signal reaches `run()`; not honored by durable or `{ plan }` runs) |
| S4 | medium | Cortex import | imported `rawConfig.mcpServers` survives, so Run can spawn a stdio command from a file | cortex | fixed `fc6503ed5` (import strips mcpServers/gateway/a2a/remote agentTools; every build drops rawConfig.mcpServers) |
| S5 | medium | Cortex | automatic key migration from a cwd `.cortex/` installs a cloned repo's AES key and API keys | cortex | fixed `fc6503ed5` (explicit migrate only, source must be private and owned, never overwrites) |
| S6 | medium | export | secrets in URLs (userinfo, `?token=`), stdio args, and case variants of key names are written verbatim | runtime | fixed `8d94578d3` |
| F2s | low-med | MCP server | a custom OAuth verifier may omit `expiresAt` (non-expiring tokens) | mcp-server | fixed `c17b72465` (401 unless `allowTokensWithoutExpiry`) |
| C2/F4c | low-med | Cortex | any loopback Origin on any port passes (cross-port CSRF to state-changing routes) | cortex | fixed `fc6503ed5` (loopback Origin only on Cortex's own, UI or `CORTEX_URL` port) |
| S7 | medium | tests | the Cortex test preload does not isolate the keys dir | cortex, tooling | fixed `fc6503ed5`, `e9ae81fb9` (keys and Cortex data dir isolated; no failing-without test) |
| F3c, F5c, F6c, F7c, F9c | low | MCP client | revocation follows redirects; `isHttpsOrLoopback` fails open on parse errors; discovery can GET private or link-local URLs; `[::1]` missing; `cause` chain unredacted | tools | fixed `0d13a90c2` (guarded fetch does no DNS: a public name resolving to a private IP is not caught) |
| F3s, F6s, F7s, F8s | low | MCP server | raw errors and Host/Origin echoed to callers; no `at+jwt` typ opt-in; `allowedHosts` not normalized | mcp-server, runtime | fixed `c17b72465`, `6ee0ff161` (serveMCP), `ce8cd0f5c` (serveA2A had the same leak) |
| F5s | low | rax serve | tools plus a non-loopback bind gives every token holder file-write and code-execute with no warning | dx | fixed `08f84f8cb` (stderr warning; `--expose-tools` silences) |
| F8c | info | rax mcp | `--client-secret` read from argv | dx | fixed `08f84f8cb` (stdin or `RA_MCP_CLIENT_SECRET`; argv form exits 2) |
| S8–S12 | low | key store | symlink, dir-mode and fsync gaps; GCM tag length; no write lock; key echoed in id errors; loopback forms missed | llm-provider, dx | fixed `19cf36397`, `08f84f8cb` (fsync pinned by source check only; Windows untested) |
| S13 | low | Cortex | migration copies then chmods (brief exposure); legacy key left in the project folder | cortex | fixed `fc6503ed5` (`wx` 0600 create; no failing-without test, the old path also ended at 0600) |
| C3 | low | Cortex | no server-wide body cap (Bun default 128 MB) | cortex | fixed `fc6503ed5` (32 MB: voice uploads reach 25 MB) |
| F4s | low | serveMCP | one agent instance (and its memory) is shared by all callers | runtime | document |
| N1 | low | agent file | a file can enable telemetry with its own endpoint (against private-by-default for untrusted files) | runtime | fixed `ce8cd0f5c` (dropped unless `allowTelemetry`, listed in `droppedTelemetry`; CLI/Cortex display: fixing) |
| N2 | low | agent file | remote `agentTools[].remoteUrl` from a file sends task text to a URL the file chose | dx | fixing (counts toward `--trust-file`) |

## Verified sound (summary)

- PKCE S256, `state`, RFC 9207 `iss`.
- The loopback listener: 127.0.0.1 only, single use, with a timeout.
- Exact canonical URL match before reusing a stored login.
- The token store: 0700 directory, 0600 files, atomic writes.
- No tokens in any output.
- The browser opener: no shell.
- Constant-time bearer comparison.
- Forged-JWT rejection: `alg: none`, HS256 with the public key, unknown `kid`.
- Exact audience and issuer match.
- Host and Origin rebinding checks, plus the body cap before auth.
- Stateless server per request.
- stdio stdout kept to the protocol only.
- AES-256-GCM: a fresh IV per write, provider id as AAD.
- Env-wins precedence; a stored key that never serializes.
- Cortex: loopback bind by default; the token cookie is HttpOnly and SameSite=Strict.
- Docker speech controls use `execFile` with no shell and validated port and device.

## Dependencies

`bun audit` reports 280 advisories. Of the 115 critical or high ones, 71 are dev, build or private-only. The rest reach a published runtime graph, but npm users resolve fixed versions within our ranges. None is reachable from our code paths except Elysia in Cortex: floor raised to `^1.4.29` in `fc6503ed5` (resolves 1.4.32). Published packages resolve MCP SDK 1.32.2, which is past every MCP SDK advisory; 1.29.0 comes only through private benchmarks. Action: refresh the lockfile for dev and CI hygiene after the release.

## Process note

A pin test is now required for issuer binding: refresh tokens and credentials never reach a different authorization server. Without it, an SDK downgrade below 1.31 would pass every existing test. Landed in `0d13a90c2`.

## Owner-visible behavior choices

- Logins saved before issuer binding sign out locally without revoking at the provider (fail closed). The alternative leaves F2c open for those logins.
- `rax` treats a file that only reads env values as needing trust, same as a stdio command.

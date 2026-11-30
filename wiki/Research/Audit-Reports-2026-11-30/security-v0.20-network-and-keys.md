---
type: audit
status: fixes-in-progress
created: 2026-11-30
tags: [audit, security, v0.20, mcp, oauth, keys, agent-file, cortex]
---

# Security audit: network and key features before v0.20.0

**Scope:** everything since v0.19.1 that opens a network surface or handles secrets: the MCP OAuth client (tools, `rax mcp`, Cortex sign-in), agents served as MCP servers (`@reactive-agents/mcp-server`, `secureServe` authenticate, `serveMCP`, `rax serve --protocol mcp`), the per-user key store (`llm-provider`, `rax keys`, Cortex migration), agent-file import and export, and Cortex routes changed since v0.19.1.

**Method:** four read-only reviews (client, server, keys and agent files, Cortex network plus dependencies). Live probes ran on 127.0.0.1 only. Standards checked: MCP 2026-07-28 authorization rules, OAuth 2.1 / RFC 9700, RFC 8707, 9207, 9728 and 9068. The parent verified every high and medium finding in code before dispatching a fix. Every fix needs a test that fails without it.

## Findings

| id | sev | area | finding | owner | status |
|---|---|---|---|---|---|
| S2 | high | agent file | `$env` markers resolve any environment name. A downloaded file can send `ANTHROPIC_API_KEY`, `GITHUB_TOKEN` or any other secret as an MCP header to an attacker host | runtime | fixing |
| S1 | high | agent file / rax | the file's `llm_config.url` sets the Ollama or LiteLLM endpoint before keys resolve, so stored or env keys go to the file's host | dx | queued |
| S3 | high | agent file / rax | stdio MCP `command` from a file runs with no warning (code execution from a downloaded file) | dx | queued |
| C1 | high | export | MCP OAuth `clientSecret` and `privateKey` exported in plaintext (Cortex agent-file and code export) | runtime | fixing |
| F1c | medium | MCP client | static client info has no issuer stamp; a server that swaps authorization servers mid-flow receives the code, PKCE verifier and client secret (GHSA-6qxp-vccf-f47h class) | tools | fixing |
| F2c | medium | MCP client | logout revocation posts the refresh token and client secret to whatever authorization server the MCP server names now | tools | fixing |
| F1s | medium | MCP server | a 100-call JSON-RPC batch starts 100 agent runs, and runs continue after disconnect; no concurrency cap | mcp-server (+ runtime signal) | fixing |
| S4 | medium | Cortex import | imported `rawConfig.mcpServers` survives, so Run can spawn a stdio command from a file | cortex | fixing |
| S5 | medium | Cortex | automatic key migration from a cwd `.cortex/` installs a cloned repo's AES key and API keys | cortex | fixing |
| S6 | medium | export | secrets in URLs (userinfo, `?token=`), stdio args, and case variants of key names are written verbatim | runtime | fixing |
| F2s | low-med | MCP server | a custom OAuth verifier may omit `expiresAt` (non-expiring tokens) | mcp-server | fixing |
| C2/F4c | low-med | Cortex | any loopback Origin on any port passes (cross-port CSRF to state-changing routes) | cortex | fixing |
| S7 | medium | tests | the Cortex test preload does not isolate the keys dir | cortex | fixing |
| F3c, F5c, F6c, F7c, F9c | low | MCP client | revocation follows redirects; `isHttpsOrLoopback` fails open on parse errors; discovery can GET private or link-local URLs; `[::1]` missing; `cause` chain unredacted | tools | fixing |
| F3s, F6s, F7s, F8s | low | MCP server | raw errors and Host/Origin echoed to callers; no `at+jwt` typ opt-in; `allowedHosts` not normalized | mcp-server | fixing |
| F5s | low | rax serve | tools plus a non-loopback bind gives every token holder file-write and code-execute with no warning | dx | queued |
| F8c | info | rax mcp | `--client-secret` read from argv | dx | queued |
| S8–S12 | low | key store | symlink, dir-mode and fsync gaps; GCM tag length; no write lock; key echoed in id errors; loopback forms missed | llm-provider | fixing |
| S13 | low | Cortex | migration copies then chmods (brief exposure); legacy key left in the project folder | cortex | fixing |
| C3 | low | Cortex | no server-wide body cap (Bun default 128 MB) | cortex | fixing |
| F4s | low | serveMCP | one agent instance (and its memory) is shared by all callers | runtime | document |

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

`bun audit` reports 280 advisories. Of the 115 critical or high ones, 71 are dev, build or private-only. The rest reach a published runtime graph, but npm users resolve fixed versions within our ranges. None is reachable from our code paths except Elysia in Cortex: raise its floor to `^1.4.29`. Published packages resolve MCP SDK 1.32.2, which is past every MCP SDK advisory; 1.29.0 comes only through private benchmarks. Action: refresh the lockfile for dev and CI hygiene after the release.

## Process note

A pin test is now required for issuer binding: refresh tokens and credentials never reach a different authorization server. Without it, an SDK downgrade below 1.31 would pass every existing test.

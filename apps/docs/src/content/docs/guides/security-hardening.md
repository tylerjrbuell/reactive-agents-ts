---
title: Security Hardening
type: how-to
description: >-
  Practical hardening checklist for production agents, tools, and MCP
  transports.
sidebar:
  order: 22
topic: safety
related:
  - guides/tools
  - guides/guardrails
  - guides/durable-hitl
  - guides/production-checklist
---

This guide focuses on secure defaults and common mistakes in real deployments.

## Baseline Security Profile

`.withBehavioralContracts()` has no declarative `AgentConfig` key, so this baseline profile is builder-only:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withGuardrails()
  .withBehavioralContracts({
    deniedTools: ["code-execute"],
    maxIterations: 10,
  })
  .withAudit()
  .withKillSwitch()
  .build();
```

## Guardrails and Contracts

- Keep `.withGuardrails()` enabled for all user-facing entry points.
- Use behavioral contracts to constrain tool access by policy, not by prompt text.
- Prefer allowlists/denylists for tools in high-trust environments.

## MCP Hardening

Transports, auth and Docker options are documented in [MCP Support](/guides/tools/mcp-tools/). This is the checklist:

- Prefer `streamable-http` with explicit auth headers for remote servers.
- For `stdio`/Docker, keep containers minimal and ephemeral (`--rm`).
- Separate host CLI env from container env; only pass required secrets.
- Always use deterministic cleanup (`await using` or `runOnce()`).
- Know which MCP tools an approval policy gates. A tool the server annotates `destructiveHint: true` or `readOnlyHint: false` is gated automatically. Configure per-server `trustMode` (`"ask"`, `"trust-hints"`, `"read-only-server"`, `"trust-all"`) and rely on `annotationsHash` rug-pull protection when granting recurring MCP calls. See [Scoped TrustGrants & 7-Step Precedence Lattice](/guides/durable-hitl/#scoped-trustgrants--7-step-precedence-lattice) and [What a policy gates](/guides/durable-hitl/#what-a-policy-gates).

## Outbound Proxy (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`)

On a network whose only route out is a forward proxy (a container with an egress allow-list), set the standard proxy variables, in either case. The harness routes these through the proxy:

- Provider calls: Anthropic, OpenAI-compatible providers, Ollama and LiteLLM, plus their model-discovery and pricing fetches.
- MCP servers over `sse` and `streamable-http`, and the Docker Hub registry lookup for registry-resolved MCP servers.
- The `web-search` providers and the `crypto-price` tool.

Rules:

- `https:` targets use `HTTPS_PROXY` and fall back to `HTTP_PROXY`; `http:` targets use `HTTP_PROXY`. `NO_PROXY` accepts hosts, domain suffixes (`.example.com`), `host:port` and `*`. With no variable set, requests go direct exactly as before.
- `HTTP_PROXY` and `HTTPS_PROXY` must be `http://` proxy URLs. An `https://` proxy URL (TLS to the proxy itself) is not supported on Node: the call fails with an error naming the variable (on Bun the native fetch may handle it). Gemini does not honour the proxy on Node. Credentials in the URL (`http://user:pass@proxy:3128`) are sent only as a `Proxy-Authorization` header and never appear in error messages or logs.
- On Node the proxy is reached with a built-in CONNECT tunnel; on Bun, with fetch's native `proxy` option. Neither adds a dependency.

Not covered, so plan egress around them:

- `stdio` and Docker MCP servers are separate processes and do not inherit the proxy. Pass the variables to the server yourself: through the server's `env` for a `stdio` server, or with `-e HTTPS_PROXY=...` in `args` for a Docker container (see [MCP Support](/guides/tools/mcp-tools/#per-server-environment-variables)).
- The `http-get` tool keeps its own DNS-pinned SSRF guard and connects directly; it does not use the proxy.
- Gemini on Node: the `@google/genai` SDK offers no fetch hook, so it connects directly. Bun honours the variables natively.

SDK clients are cached, so a provider client picks up the variables when it is first built; set them before the agent starts.

## Secret Management

- Never embed secrets in docs examples committed to source control.
- Keep per-server credentials in environment variables.
- Pass only minimal auth headers per MCP server.

## Tool Risk Reduction

- Disable `code-execute` unless strictly required. By default it runs model-written JavaScript/TypeScript (Bun) or Python 3 (host `python3`) as a subprocess on the host. **It is not isolated:** the code runs as your OS user, can read host files by absolute path and has the host's network access. Only `PATH` and `HOME` are passed in its environment, so your API keys are not. Set `RA_SANDBOX=docker` to run it in a throwaway container instead (no host fallback; the Python path through Docker is untested). See [code-execute](/guides/tools/built-in-tools/#code-execute).
- **Keep seccomp on in the Docker sandbox.** Sandbox containers apply a seccomp profile that blocks `mount`, `ptrace`, `bpf`, kernel-module and networking syscalls, among others. A missing profile fails the run closed with a `ToolExecutionError`; it never runs unfiltered silently. `useSeccomp: false` on `DockerSandboxConfig` is the only opt-out; leave it at the default `true`. Installs of `@reactive-agents/tools` 0.19.0 and earlier shipped without the profile, so upgrade to 0.19.1 or later.
- **`shell-execute` (host terminal)** — runs allowlisted CLI commands on the machine hosting the agent. Treat it as high privilege: only enable when you understand the default allowlist/blocklist, and prefer Docker-isolated or custom-hardened registration for anything user-facing. In **Cortex**, host shell is off by default and must be explicitly enabled in the Lab builder; the UI surfaces this as an at-your-own-risk choice.
- Require approval for state-changing tools where possible — gate them with `.withApprovalPolicy({ tools: [...], mode: "detach" })` so the run waits for a human; add `.withDurableRuns()` when the pause must survive process death. See [Human-in-the-Loop Approval](/guides/durable-hitl/).
- Isolate file-write scope to approved directories.

## Trust Boundaries

Each boundary below is enforced by the framework; know where it ends.

- **File root and secret paths.** `file-read`, `file-write`, `file-edit`, `list-directory` and `grep` are confined to the file root, with symlinks resolved first. They also refuse credential paths inside the root (`.env`, `.env.*`, `.ssh`, `.cortex`, `secret.key`, `provider-keys.json`, ...). A host that needs one opts out explicitly by wrapping the call in `withSecretPathAccess` from `@reactive-agents/tools`.
- **Shell.** `shell-execute` (only with `.withTools({ terminal: true })`) uses a program allow-list. `sed` and `awk` programs are parsed and refused unless every construct is known safe (no `e`/`w`/`r`, `system()`, `getline`, pipes or output redirects), `sort --compress-program` is refused, and option values are path-checked. `gh` and `gws` credentials are forwarded only when that command is granted.
- **SSRF.** `assertPublicUrl` blocks private, loopback, link-local and cloud-metadata targets, including IPv6-mapped, NAT64 and 6to4 forms of them. Metadata addresses stay blocked even with `allowPrivate`. `assertPublicUrl` alone checks one DNS answer and the caller's `fetch()` resolves the name again, so a DNS-rebinding server can answer public first and private second. For a user-controlled URL use `fetchPinned` from `@reactive-agents/runtime-shim`: it resolves once, checks every answer, connects to that address (the `Host` header and TLS server name keep the real hostname), and re-validates and re-pins every redirect hop (default cap 5; credential headers are dropped on cross-origin hops). Refusals reject with a `PublicUrlError` (`_tag: "PublicUrlError"`). It does not decompress responses or honour proxy environment variables.
- **Approval policy.** `requiresApproval` on a tool is not enforced by itself. Call `.withApprovalPolicy()` so the run waits for a human. Once a policy is set, it gates every registered tool with `requiresApproval: true`, MCP tools annotated as writing, `.withAgentTool()` sub-agent tools (their `requiresApproval` defaults to `true`) and `agent.registerTool()` tools that set the flag, under every strategy ([What a policy gates](/guides/durable-hitl/#what-a-policy-gates)). Before 0.19, MCP, sub-agent and `registerTool()` tools ran ungated. Rules match the program that runs, so `git -C dir push` and `env git push` still match a `"git push"` rule.
- **Code-action under a policy.** `code-action` runs tool calls inside a sandbox worker, past the gate, so it refuses the run when a tool it can call is gated, when `commands` rules meet a callable `shell-execute`, or when `requireFor` is set. Check ahead of a run with `codeActionApprovalConflict` from `reactive-agents`. See [Code-action and approval](/guides/durable-hitl/#code-action-and-approval).
- **Redaction.** Traces, logs and OTel exports redact common API-key formats, PEM private keys, `Basic` credentials and `password=` / `secret=` / `token=` assignments. Redaction is pattern-based: keep unusual secret formats out of prompts and tool output.
- **File modes.** Traces, logs, durable runs (`runs.db`), memory, scratchpad spill files and `.cortex/` are created owner-only (directories `0700`, files `0600`). Existing files keep their modes.
- **Gateway access control.** Set `accessControl` on the gateway explicitly, with `accessPolicy: "allowlist"` and platform-prefixed `allowedSenders` (`signal:+15551234567`). Do not rely on defaults for a channel that reaches a tool-using agent. Empty webhook secrets fail closed. See [Gateway](/features/gateway/).
- **SDK server.** `rax deploy --mode sdk` generates a server that requires `Authorization: Bearer <RAX_API_KEY>` on `/chat` and `/chat/stream`. Set `RAX_API_KEY` yourself; otherwise a random key is printed once at startup.
- **Cortex.** Loopback needs no token. Any other bind requires `CORTEX_TOKEN`. See [Settings and keys](/features/cortex/settings-and-keys/#access-token).

## Your Own HTTP Endpoints (`secureServe`)

When you put an agent behind your own HTTP endpoint, start it with `secureServe` from `@reactive-agents/runtime-shim` instead of a bare server. The framework's own servers (health, A2A, the MCP server) use it too.

- **Loopback by default.** `hostname` defaults to `127.0.0.1`. Binding any other interface without `token` or `authenticate` rejects at startup.
- **Body cap first.** A request whose `Content-Length` exceeds `maxBodyBytes` (default 1 MiB) gets `413` before authentication or your handler runs.
- **One auth mode.** Pass a static `token` (every request needs `Authorization: Bearer <token>`, compared in constant time, else `401`) or an `authenticate(req)` hook, not both. Passing both is a type error and rejects at startup with `SecureServeConfigError`.

The `authenticate` hook (v0.20) suits OAuth 2.1 resource-server mode or any custom check. It returns `{ ok: true, auth }`, and `fetch(req, auth)` receives `auth`; or `{ ok: false, response }`, and that response (for example a `401` with a `WWW-Authenticate` challenge, or a `403`) is sent as is. A hook that throws or rejects fails closed with a bare `401`; the error text never reaches the client.

```typescript
import { secureServe } from "@reactive-agents/runtime-shim";

// Your token check, for example JWT verification against your authorization server.
declare function verifyAccessToken(header: string | null): Promise<{ id: string } | undefined>;

const server = await secureServe({
  hostname: "0.0.0.0",
  port: 8080,
  authenticate: async (req) => {
    const principal = await verifyAccessToken(req.headers.get("authorization"));
    return principal
      ? { ok: true, auth: principal }
      : { ok: false, response: new Response("Unauthorized", { status: 401 }) };
  },
  fetch: async (req, principal) => {
    const result = await agent.run(await req.text());
    return Response.json({ output: result.output, user: principal.id });
  },
});
```

To expose an agent as an MCP server, `rax serve` and `agent.serveMCP()` already run on `secureServe` (`token` or `oauth`); see [Serve over MCP](/guides/serve-over-mcp/#security).

## Audit

- Enable `.withAudit()` to preserve action history for investigations.
- Subscribe to security-relevant events and alert in near real-time.

## Incident Readiness

- Wire kill switch activation into on-call procedures.
- Add alerts for repeated guardrail violations and budget exhaustion.
- Keep a tested rollback path for model/provider configuration changes.

## Deployment Checklist

- [ ] Guardrails enabled
- [ ] Behavioral contracts defined
- [ ] Kill switch enabled
- [ ] `.withApprovalPolicy()` set for state-changing tools
- [ ] Gateway `accessControl` set; `RAX_API_KEY` / `CORTEX_TOKEN` set where those servers are exposed
- [ ] MCP transports authenticated and scoped
- [ ] Agent disposal guaranteed
- [ ] Audit logging enabled
- [ ] Budget limits configured
- [ ] On-call alerts wired

## What's Next

- [Guardrails](/guides/guardrails/) — the injection/PII/toxicity detection layer this checklist builds on
- [Production Checklist](/guides/production-checklist/) — the full deployment checklist, security is one section of
- [Production Deployment](/cookbook/production-deployment/) — a worked example applying this hardening

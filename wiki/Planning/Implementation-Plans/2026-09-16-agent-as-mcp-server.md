# Agent-as-MCP-Server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Revised 2026-09-17** after (a) the A2A repair merged (`4fa3590f`), making `agent.serveA2A()` the real precedent, and (b) security research into the MCP authorization spec. Revisions: OAuth 2.1 resource-server mode added (Tasks 4-5), DNS-rebinding/Origin protection added (Task 3), stdio added to the CLI (Task 7), `serveMCP()` option shape aligned with `serveA2A()`, stale A2A findings section removed.

**Goal:** Let any Reactive Agents agent be exposed as an MCP server — callable from Claude Desktop, Cursor, Windsurf, Cline, and any MCP host — with a security posture that is spec-compliant for remote deployment, not just safe on loopback.

**Architecture:** A new leaf package `@reactive-agents/mcp-server` wraps the SDK's `McpServer` and registers the agent as **one** tool (`run_agent`). The agent arrives as an injected executor, so the package depends on neither `runtime` nor `reasoning`. Three auth tiers:

| Tier | Transport | Auth | When |
|---|---|---|---|
| Local process | stdio | none (OS process boundary) | Host spawns `rax serve --protocol mcp --transport stdio` |
| Local network | streamable HTTP on loopback | none, or static bearer `token` | Dev, same-machine hosts |
| Remote | streamable HTTP, non-loopback | static bearer `token` **or** OAuth 2.1 resource server | Shared/multi-tenant deployment |

All HTTP goes through `secureServe` (fail-closed: non-loopback bind without auth throws). The runtime exposes `await agent.serveMCP()` returning a stop handle, mirroring `agent.serveA2A()`.

**Tech Stack:** TypeScript (strict), `@modelcontextprotocol/server@~2.4.0` + `@modelcontextprotocol/client@~2.4.0` (amended 2026-12-13, GH #328: migrated from `@modelcontextprotocol/sdk@^1.32.2` to MCP v2 `2026-07-28` stateless `createMcpHandler`, `server/discover` with `cacheHints`, `Mcp-Method`/`Mcp-Name` routing header validation, and `serveAgentMcpStdio`; pinned to `~2.4.0` to preserve slim-install zero-`@opentelemetry/*` guarantees), `jose@^6` for JWT/JWKS, `bun:test`, `secureServe` from `@reactive-agents/runtime-shim`.

**Progress (2026-11-30):** Tasks 1-3 built by gateway-warden in `packages/mcp-server` (owner approved as sweep item G). Task 0 is partial: steps 1-3 (live spec read) still open and still block Task 5. Rulings that changed this plan are marked "amended 2026-11-30" below.

**Spec:** No separate RA spec. External authority: MCP specification, Authorization section (modelcontextprotocol.io/specification/…/basic/authorization) and Streamable HTTP transport section. Scoping doc: `wiki/Planning/Implementation-Plans/2026-09-16-capability-expansion-scoping.md` (Track B).

---

## Research basis

### Verified against installed code (2026-09-17)

- **SDK auth helpers are Express-only.** `requireBearerAuth` returns an Express `RequestHandler` (`sdk/dist/esm/server/auth/middleware/bearerAuth.d.ts:1,34`); `mcpAuthMetadataRouter` returns `express.Router` (`server/auth/router.d.ts:88`). RA serves web-standard `Request → Response` via `secureServe`, so these cannot be used directly. **Reusable:** the types `OAuthTokenVerifier` (`server/auth/provider.d.ts:62`), `AuthInfo` (`server/auth/types.d.ts`, includes `resource?: URL` for RFC 8707), `OAuthProtectedResourceMetadataSchema` (`shared/auth.d.ts:9`), `getOAuthProtectedResourceMetadataUrl` (`server/auth/router.d.ts:100`), and `WebStandardStreamableHTTPServerTransport.handleRequest(req, { authInfo })` (`server/webStandardStreamableHttp.d.ts:116,201`).
- **Transport has DNS-rebinding protection built in:** `allowedHosts`, `allowedOrigins`, `enableDnsRebindingProtection` (`webStandardStreamableHttp.d.ts:84-96`).
- **`jose` is not a direct dependency of any package** (only transitive via the SDK). Must be declared.
- **`secureServe`** (`packages/runtime-shim/src/secure-serve.ts`) supports only a static token: constant-time compare, 401 with bare `WWW-Authenticate: Bearer`, 1 MiB body cap, throws on non-loopback without `token`. No hook for pluggable auth — Task 4 adds one.
- **`serveA2A()` shape** (`packages/runtime/src/reactive-agent.ts:977-986`): every option optional — `{ port?, description?, hostname?, token?, name?, basePath? }`, `name` defaults to `this._name ?? this.agentId`, returns `{ port, stop() }`. Its executor maps `result.success === false` to a failure using `result.error ?? abstention reason ?? output` — `serveMCP()` must reuse that exact message logic, not reinvent it.
- **CLI env vars** are now `RA_A2A_HOST`/`RA_A2A_TOKEN` with `RA_SERVE_*` as deprecated fallback (`apps/cli/src/commands/serve.ts:143-144`).
- **MCP client** (`packages/tools/src/mcp/mcp-client.ts:384,390`) sends only static headers — RA cannot consume OAuth-protected remote MCP servers. Out of scope here; see Follow-ups.

### MCP authorization requirements (from spec research)

RA's MCP server is an **OAuth resource server only**. It never hosts an authorization server, never issues tokens, never does dynamic client registration.

| Requirement | Source | Status for resource server | This plan |
|---|---|---|---|
| OAuth 2.1 bearer tokens on HTTP transport | MCP Authorization | Required when auth is used on HTTP | Task 5 |
| Stdio transport uses environment credentials, not OAuth | MCP Authorization | Spec carve-out | Task 7 (stdio has no auth layer) |
| Protected Resource Metadata at `/.well-known/oauth-protected-resource` | RFC 9728 | MUST | Task 5 |
| `WWW-Authenticate: Bearer resource_metadata="…"` on 401 | RFC 9728 §5.1 | MUST | Task 5 |
| Token audience bound to this server (reject tokens minted for others) | RFC 8707 | MUST validate | Task 5 |
| No token passthrough to upstream APIs | MCP Security Best Practices | MUST NOT | Global Constraint + Task 6 test |
| `Origin` header validation / DNS-rebinding protection | Streamable HTTP transport | MUST validate Origin | Task 3 |
| Bind localhost when running locally | Streamable HTTP transport | SHOULD | Already `secureServe` default |
| HTTPS for non-loopback authorization endpoints | OAuth 2.1 | MUST | Task 5 (validate `resource` URL scheme) |
| Authorization Server Metadata (RFC 8414), PKCE, DCR (RFC 7591) | OAuth 2.1 / MCP | Obligations on the **authorization server and client**, not the resource server | Not implemented — external IdP's job |
| Scope challenge on insufficient scope (403 `insufficient_scope`) | RFC 6750 §3.1 | SHOULD | Task 5 |

### Threat → mitigation → pinning test

| Threat | Mitigation | Test |
|---|---|---|
| Confused deputy / token replay from another resource | `aud` MUST contain the configured canonical `resource` URI | T5: token with foreign `aud` → 401 |
| Token passthrough | Executor receives input only; bearer token never reaches the agent | T6: grep-pin executor signature + tool runs with no token in args/env |
| Forged JWT | JWKS signature verify, algorithm allowlist (asymmetric only, never `none`/`HS*`), `iss` exact match | T5: `alg:none`, HS256-signed, wrong-issuer tokens → 401 |
| Expired / not-yet-valid token | `exp`/`nbf` with ≤60s clock tolerance | T5 |
| Custom verifier silently skips audience | RA re-checks `AuthInfo.resource` after any custom verifier; missing `resource` → reject (fail closed) | T5 |
| DNS rebinding against loopback server | Transport `enableDnsRebindingProtection` with `allowedHosts`/`allowedOrigins` defaulted from the bind address | T3: foreign `Host`/`Origin` → 403 |
| Unauthenticated network exposure | `secureServe` throws on non-loopback bind without token or authenticator | T3, T4 |
| Session hijacking | Stateless transport (no session IDs). If stateful mode is ever added, IDs MUST be `crypto.randomUUID()` and bound to the auth principal | Design constraint, noted in code comment |
| Token leakage via logs/errors | Never log `Authorization` header or token; error bodies never echo the token | T5: 401 body does not contain the token |
| Oversized request DoS | `secureServe` 1 MiB cap already applies before auth runs | Existing `secure-serve.test.ts` |

### Claims NOT verified — Task 0 must resolve before Task 5

The research pass reported a **2026-07-28 MCP spec revision** that (a) makes RFC 9728 and RFC 8707 MUST-level and (b) adds RFC 8693 Token Exchange and standardized scope step-up. The installed SDK's latest protocol version is `2025-11-25`, and this could not be confirmed from source. Task 0 checks the live spec. If RFC 8693 is confirmed as a *resource-server* obligation, add it as a follow-up plan — do not expand Task 5.

---

## Global Constraints

- Strict TypeScript. No `any`, no new `as unknown as` (repo gate ceiling 78, currently 79 — do not add).
- `packages/mcp-server` must NOT import `@reactive-agents/runtime` or `@reactive-agents/reasoning`. The agent arrives as an injected executor.
- Library code never calls `process.exit` (precedent: `packages/tools/src/mcp/mcp-client.ts:115-120`). `apps/cli` may.
- New package version follows the lockstep version, `0.19.1` at build time (amended 2026-11-30; was `0.16.0`; `check-version-sync.sh` enforces). Workspace deps on sibling packages pin the same version.
- ~~Use `McpServer` + `registerTool`~~ Amended 2026-11-30: use the low-level `Server` with a plain JSON Schema tool, as `@reactive-agents/docs-mcp` does. `registerTool` needs a zod schema from the SDK's own nested zod (4.3.6). Measured: the hoisted workspace zod 3.25.76 gives TS2589 (excessively deep), its `zod/v4` subpath and a separately installed zod 4.6.7 are not assignable to the SDK's `AnySchema`. Pinning zod to the SDK's exact nested version would couple us to the SDK's lockfile. Revisit on the next SDK upgrade.
- All HTTP goes through `secureServe`. Never call `Bun.serve` directly.
- **Security constraints (binding, reviewers check each):**
  - The bearer token (static or OAuth) MUST NOT be passed to the executor, the agent, any tool, logs, or error bodies.
  - Every auth failure path fails closed. Missing config, unreachable JWKS, verifier throw, missing `resource` on `AuthInfo` → reject the request, never allow.
  - `token` and `oauth` are mutually exclusive — passing both throws at startup.
  - No new dependency beyond `jose`. No auth logic copied from blog posts; behavior is derived from the RFCs cited above and pinned by tests.
  - Auth tests use real signed JWTs (generate a key pair with `jose` in the test) and a real JWKS served from a local ephemeral HTTP server. No mocked verifier for the security-property tests.

---

### Task 0: Verify the current MCP authorization spec

**Files:** none (research only). Record findings in the task report and, if anything differs from the Research basis table above, amend this plan file in the same commit.

- [x] **Step 1:** Fetch the current MCP specification Authorization page and Streamable HTTP transport page from modelcontextprotocol.io. Note the spec revision date. *(Open 2026-11-30: the Tasks 0-3 mission had no web access. The controller reports the current revision is 2026-07-28 (stateless core, Tasks/Apps extensions); not re-read from source here.)*
- [x] **Step 2:** For each row of the requirements table, confirm or correct the requirement level (MUST/SHOULD) with a quoted sentence from the spec. *(Open; blocks Task 5.)*
- [x] **Step 3:** Confirm or refute the reported 2026-07-28 revision and whether RFC 8693 Token Exchange is a resource-server obligation. *(Revision existence reported by the controller 2026-11-30; RFC 8693 question still open; blocks Task 5.)*
- [x] **Step 4:** Check npm for the latest `@modelcontextprotocol/sdk` version. If a newer version supports a newer protocol revision, record it. Do **not** bump the dependency in this task — note it as a ruling for the controller. *(2026-11-30: latest is 1.32.2, verified by the controller with `npm view`; it speaks protocol `2025-11-25`, so no SDK release implements the 2026-07-28 revision yet. Build on 1.32.2; upgrade path: when an SDK speaks 2026-07-28, re-run this task, then re-check the transport options below, since 1.32.2 already deprecates the transport's `allowedHosts`/`allowedOrigins`/`enableDnsRebindingProtection` in favour of external middleware.)*
- [x] **Step 5:** Commit any plan amendment: `docs(plan): verify MCP authorization spec requirements`. *(Amendments landed with Tasks 1-3; the parent commits.)*

**Steps 1-3 done (2026-11-30, controller, read from `modelcontextprotocol.io/specification/2026-07-28/basic/authorization` and `.../transports/streamable-http`; the pages show no date, only the path).** Resource-server (MCP server) obligations, quoted:
- Protected Resource Metadata: "MCP servers **MUST** implement OAuth 2.0 Protected Resource Metadata ([RFC9728])." The well-known path and required fields are not restated (examples use `/.well-known/oauth-protected-resource`); follow RFC 9728. The 401 `WWW-Authenticate` example carries `resource_metadata=` and `scope=`; "MCP servers **SHOULD** include a `scope` parameter."
- Audience: "MCP servers **MUST** validate that access tokens were issued specifically for them as the intended audience, according to RFC 8707 Section 2." "MCP servers **MUST** only accept tokens that are valid for use with their own resources." "MCP servers **MUST NOT** accept or transit any other tokens."
- Tokens: "Access tokens **MUST NOT** be included in the URI query string"; Authorization header only. "Invalid or expired tokens **MUST** receive an HTTP 401 response." Insufficient scope: "the server **SHOULD** respond with: HTTP 403 Forbidden" with `error="insufficient_scope"`, `scope`, `resource_metadata`.
- Transport: "Servers **MUST** validate the `Origin` header on all incoming connections" (403 on invalid; Task 3 does this). "When running locally, servers **SHOULD** bind only to localhost." 2026-07-28 removes protocol-level sessions and the GET stream (do not mint or echo `Mcp-Session-Id`; 405 for GET/DELETE, which Task 3 already does) and requires `MCP-Protocol-Version` to match the body `_meta` value (400 otherwise); applies once an SDK speaks 2026-07-28.
- RFC 8693 token exchange: **not mentioned**; not a server obligation.
- New in 2026-07-28 (authorization-server/client side, not ours): Client ID Metadata Documents SHOULD be supported and DCR is deprecated; authorization servers MUST offer RFC 8414 or OIDC Discovery; `iss` in authorization responses is SHOULD (may become MUST). Servers "**SHOULD NOT** include `offline_access` in `WWW-Authenticate` scope." Authorization is OPTIONAL, and stdio servers "**SHOULD NOT** follow this specification" (credentials from the environment).
Task 5 is unblocked: build to these rows.

**Other Research-basis corrections (2026-11-30):** `@modelcontextprotocol/sdk` 1.32.2 deprecates the transport-level DNS-rebinding options (`webStandardStreamableHttp.d.ts`: "Use external middleware"), so Task 3 validates `Host`/`Origin` in `http.ts` before the transport. A stateless transport cannot be reused across requests (it throws), so Task 3 builds a fresh server and transport per POST.

---

### Task 1: Scaffold the `@reactive-agents/mcp-server` package

**Files:**
- Create: `packages/mcp-server/package.json`, `tsconfig.json`, `src/index.ts`, `README.md`

*(Done 2026-11-30. Built as: version `0.19.1`, deps `@modelcontextprotocol/sdk ^1.32.2` + `@reactive-agents/runtime-shim 0.19.1`, no `jose` until Task 5, no zod (see Global Constraints). `exports.bun` points at `./dist` like every package since fe4b058d3, not `./src` as the warning below assumed; repo code reaches `src` through root tsconfig `paths`. Own `tsup.config.ts` keeps the SDK external. `tests/tsconfig.json` typechecks the tests too.)*

- [x] **Step 1: package.json** — use the structure of an existing leaf package. Dependencies:

```json
{
  "name": "@reactive-agents/mcp-server",
  "version": "0.16.0",
  "description": "Expose a reactive-agents agent as an MCP server — callable from Claude Desktop, Cursor, and any MCP host",
  "type": "module",
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.29.0",
    "@reactive-agents/runtime-shim": "0.16.0",
    "jose": "^6.2.2"
  }
}
```

⚠️ Check the `exports` block against the majority convention: `grep -l '"bun": "./src' packages/*/package.json | wc -l` versus `'"bun": "./dist'`. Follow the majority (most packages point `bun` at `./src`, so edits are live with no rebuild). Fill `keywords`, `repository.directory`, `homepage`, `bugs`, `publishConfig`, `files`, `scripts` to match siblings.

- [x] **Step 2: tsconfig** — copy a sibling leaf package's verbatim.
- [x] **Step 3: Stub entrypoint** exporting from `./agent-mcp-server.js` (red until Task 2 — intended).
- [x] **Step 4:** `bun install`; confirm `node_modules/@reactive-agents/mcp-server` symlinks to the package.
- [ ] **Step 5: Commit** (parent commits) `chore(mcp-server): scaffold the @reactive-agents/mcp-server package`

---

### Task 2: The MCP server — agent as one tool, any transport

**Files:**
- Create: `packages/mcp-server/src/agent-mcp-server.ts`
- Test: `packages/mcp-server/tests/agent-mcp-server.test.ts`

**Interfaces produced:**
- `type AgentExecutor = (input: string, context: { readonly signal?: AbortSignal }) => Promise<{ readonly output: string; readonly success: boolean }>`
- `interface AgentMcpServerOptions { name: string; description: string; version?: string; executor: AgentExecutor; toolName?: string }`
- `interface AgentMcpServerHandle { readonly server: McpServer; connect(transport: Transport): Promise<void>; close(): Promise<void> }`
- `createAgentMcpServer(options): AgentMcpServerHandle`

The executor's `context` deliberately carries **no auth information**. That is the no-passthrough boundary.

*(Done 2026-11-30. `AgentMcpServerHandle.server` is the low-level `Server`, not `McpServer` (see Global Constraints). Invalid `input` (missing, non-string, blank) and an unknown tool name are `InvalidParams` protocol errors, so the client's `callTool` rejects. A 7th test pins that the executor context holds only `signal` and that closing the server aborts it. Errors: `McpServerConfigError` (tagged, in `src/errors.ts`) and a `messageOf` guard, so the string-throw and `instanceof` ledgers stay at baseline. The tests were written after the implementation, so the mutation runs stand in for Step 2: stubbing the executor call failed 8 tests across both files; restored, 20/20 pass.)*

- [x] **Step 1: Write the failing test** using `InMemoryTransport.createLinkedPair()` (real protocol round-trip, not a mock). Cases:
  1. Advertises exactly one tool, default name `run_agent`, description contains the configured description.
  2. **RED-ON-CUT:** `tools/call` invokes the executor with the caller's `input`, and the output reaches the client.
  3. `success: false` → `isError: true` with the output text.
  4. Executor throw → `isError: true` with the message; server still answers `tools/list` afterward.
  5. Custom `toolName` honored.
  6. Missing/non-string `input` → MCP input-validation error, executor NOT called.
- [x] **Step 2:** Run, confirm FAIL.
- [x] **Step 3: Implement.** `registerTool` signature: `sdk/dist/esm/server/mcp.d.ts:150-157`. Use a Zod shape `{ input: z.string().min(1) }` if `zod` is already a workspace dependency (`grep -rn '"zod"' packages/*/package.json`); otherwise pick the overload needing no new package and record the choice. Pass the tool callback's `extra.signal` into the executor context so host cancellation (`notifications/cancelled`) reaches the agent. Catch executor throws and return `isError: true` — a failed run must not take the server down.
- [x] **Step 4:** Run, confirm PASS (6 tests). `bunx tsc --noEmit` clean, no casts.
- [ ] **Step 5: Commit** (parent commits) `feat(mcp-server): expose an agent as a single MCP tool over any transport`

---

### Task 3: Streamable HTTP on `secureServe`, with Origin/Host validation

**Files:**
- Create: `packages/mcp-server/src/http.ts`
- Modify: `packages/mcp-server/src/index.ts`
- Test: `packages/mcp-server/tests/http-transport.test.ts`

**Interfaces produced:**
- `interface ServeAgentMcpHttpOptions extends AgentMcpServerOptions { port?: number; hostname?: string; token?: string; path?: string; allowedOrigins?: readonly string[] }`
- `serveAgentMcpHttp(options): Promise<{ readonly port: number; readonly url: string; stop(): Promise<void> }>`

`path` defaults to `/mcp`. Requests to any other path get 404.

*(Done 2026-11-30. Rulings: (a) `Host`/`Origin` validation runs in `http.ts` before the transport, because SDK 1.32.2 deprecates the transport's own options; same 403 JSON-RPC shape (`code -32000`). Host matching is port-agnostic, like the SDK's `hostHeaderValidation` middleware. (b) `allowedHosts` defaults to `localhost`, `127.0.0.1` and `[::1]` for a loopback bind, and to the bound hostname for any other bind. A wildcard bind (`0.0.0.0`, `::`) without `allowedHosts` throws `McpServerConfigError`. (c) `allowedOrigins` defaults to none: any `Origin` header gets 403 unless listed. No `Origin` is allowed. (d) A fresh server and transport per POST (stateless, `enableJsonResponse`); GET/DELETE get 405 with `Allow: POST`. (e) Default port 3001. (f) Transport `maxRequestBodySize` matches `secureServe`'s 1 MiB, which also covers chunked bodies. (g) Dropping the HTTP request closes the server, which aborts the executor `signal`; the handler then settles with 499, otherwise `stop()` hangs on the pending JSON reply (found by the test). Tests were written after the implementation; mutation runs stand in for Step 3: no Host check failed 1 test (foreign Host), no Origin check failed 2, not passing `token` to `secureServe` failed the bearer test. All restored, 20/20 pass.)*

- [x] **Step 1: Read** `webStandardStreamableHttp.d.ts:40-146` for the option names and the stateless-mode rule (omit `sessionIdGenerator` ⇒ stateless). Do not rely on this plan for option names.
- [x] **Step 2: Write the failing test.** Bind on port 0, drive with the SDK's `StreamableHTTPClientTransport` against the real URL. Cases:
  1. **RED-ON-CUT:** real HTTP client reaches the executor.
  2. Non-loopback bind without `token` rejects with `/refusing to bind non-loopback/` (inherited `secureServe` property — if red, the implementation bypasses `secureServe`).
  3. With `token`: request without `Authorization` → 401; with correct bearer → success.
  4. **DNS rebinding:** a raw `fetch` with `Host: evil.example` → 403 (or the transport's rejection status — read the source and pin the actual one). A raw `fetch` with `Origin: https://evil.example` → rejected. A request with no `Origin` (non-browser client) → allowed.
  5. Request to `/other` → 404.
- [x] **Step 3:** Run, confirm FAIL.
- [x] **Step 4: Implement.** Stateless transport. Enable `enableDnsRebindingProtection`. Default `allowedHosts` to `["127.0.0.1:<port>", "localhost:<port>", "[::1]:<port>"]` for a loopback bind — note the port is only known after bind with `port: 0`, so construct the transport after `secureServe` resolves or read how the transport matches hosts and handle it. For a non-loopback bind, require the caller to supply `allowedOrigins`/`allowedHosts` explicitly or derive them from `hostname:port`; record the ruling. Comment on the stateless choice: if stateful mode is added later, session IDs MUST be `crypto.randomUUID()` and bound to the authenticated principal.
- [x] **Step 5:** `bun test packages/mcp-server` PASS.
- [ ] **Step 6: Commit** (parent commits) `feat(mcp-server): serve an agent over streamable HTTP with Origin/Host validation`

---

### Task 4: `secureServe` pluggable authenticator

**Files:**
- Modify: `packages/runtime-shim/src/secure-serve.ts`
- Test: `packages/runtime-shim/tests/secure-serve.test.ts` (extend)

**Why here and not in `mcp-server`:** the fail-closed "no non-loopback bind without auth" rule lives in `secureServe`. OAuth mode must satisfy that rule through the same boundary, not by passing a dummy token or adding a bypass flag.

**Interface produced (additive — existing callers unchanged):**

```ts
export type AuthenticateResult<TAuth> =
  | { readonly ok: true; readonly auth: TAuth }
  | { readonly ok: false; readonly response: Response };

export interface SecureServeOptions<TAuth = undefined> extends Omit<ServeOptions, "fetch"> {
  readonly token?: string;
  readonly authenticate?: (req: Request) => Promise<AuthenticateResult<TAuth>>;
  readonly maxBodyBytes?: number;
  readonly fetch: (req: Request, auth: TAuth | undefined) => Response | Promise<Response>;
}
```

Adjust names/generics to what compiles cleanly against the existing `ServeOptions` in `packages/runtime-shim/src/types.ts` and the 5 existing callers (`a2a`, `health`, `judge-server`, `cli serve`, tests). Existing callers pass a one-argument `fetch` — confirm that still type-checks without edits.

**Done 2026-11-30 (core-warden).** Shipped as a discriminated union, not the single interface sketched above: `SecureServeOptions<TAuth = never> = SecureServeTokenOptions | SecureServeAuthenticatorOptions<TAuth>`. In authenticator mode `fetch(req, auth: TAuth)` gets a defined `auth`. Passing both `token` and `authenticate` is a type error and also rejects at runtime with `SecureServeConfigError` (tagged). The 5 callers compile unchanged. Test 6 passed before the change too, because the cap already ran first; it pins that order.

- [x] **Step 1: Write failing tests:**
  1. `token` and `authenticate` both set → rejects at startup.
  2. Non-loopback bind with `authenticate` and no `token` → allowed to bind.
  3. `authenticate` returning `{ ok: false, response }` → that response is returned; `fetch` never called.
  4. `authenticate` throwing → 401, `fetch` never called (fail closed), and the thrown message is not in the body.
  5. `authenticate` success → `fetch` receives the `auth` value.
  6. Body-size cap still runs **before** `authenticate` (oversized request → 413, `authenticate` never called — prevents spending JWKS/crypto work on junk).
- [x] **Step 2:** Run, confirm FAIL. **Step 3:** Implement. **Step 4:** `bun test packages/runtime-shim` plus the existing A2A/health/judge-server suites green.
- [ ] **Step 5: Commit** `feat(runtime-shim): pluggable fail-closed authenticator for secureServe` *(the parent commits)*

---

### Task 5: OAuth 2.1 resource-server mode

**Blocked by Task 0.** If Task 0 changed any requirement level, follow the amended table.

**Files:**
- Create: `packages/mcp-server/src/oauth.ts`
- Modify: `packages/mcp-server/src/http.ts`, `src/index.ts`
- Test: `packages/mcp-server/tests/oauth.test.ts`

**Interfaces produced:**

```ts
export interface McpOAuthOptions {
  /** Canonical URI of this MCP server, e.g. "https://agents.example.com/mcp". Tokens MUST be minted for it (RFC 8707). */
  readonly resource: string;
  /** Authorization server issuer(s) listed in protected-resource metadata. JWT `iss` must match one exactly. */
  readonly authorizationServers: readonly string[];
  /** JWKS endpoint. Required for the built-in JWT verifier. */
  readonly jwksUri?: string;
  /** Scopes every call requires. Advertised as `scopes_supported`. */
  readonly requiredScopes?: readonly string[];
  /** Accepted JWS algorithms. Default ["RS256", "ES256", "EdDSA"]. Symmetric and "none" are rejected even if listed. */
  readonly algorithms?: readonly string[];
  /** Escape hatch for opaque tokens (e.g. RFC 7662 introspection). RA still enforces `resource` and scopes on its result. */
  readonly verifier?: OAuthTokenVerifier;
}
```

`ServeAgentMcpHttpOptions` gains `oauth?: McpOAuthOptions`, mutually exclusive with `token`.

*(Built 2026-11-30 by gateway-warden in `src/oauth.ts` (`createOAuthGate`), 21 tests in `tests/oauth.test.ts`; package 41/41. Rulings: (a) `AuthInfo` is **not** passed to `transport.handleRequest`. Nothing reads it, and keeping it out leaves no path from the token to the executor. `secureServe`'s `fetch` receives only an access decision (`"metadata" | "authorized"`). (b) Metadata is served at both `/.well-known/oauth-protected-resource` and the RFC 9728 §3.1 path-suffixed form (`…/mcp`). `resource_metadata` points at the suffixed form on `resource`'s origin. (c) Exactly one of `jwksUri` and `verifier` is required; both or neither is refused at startup. `jwksUri` and `authorizationServers` follow the same https-unless-loopback rule as `resource`. (d) `exp` is required (`requiredClaims: ["exp"]`). `scope` (space-delimited) is read first, then an `scp` array, because Okta and Entra ID use `scp`. (e) A query-string `access_token` gets 400 `invalid_request`, even when a valid header is present. (f) `offline_access` is filtered out of the challenge `scope`. (g) Scope tokens are validated against RFC 6749 §3.3 at startup, so a scope cannot break the quoted header. (h) The custom-verifier path also rejects a past `expiresAt` (60 s leeway). RED-ON-CUT by mutation: removing `audience` made the confused-deputy test fail (20/21). Disabling the scope check made the `insufficient_scope` test fail (20/21). Disabling the custom-verifier resource check made both resource tests fail (19/21). All were restored: 21/21. `agent.serveMCP` forwarding of `oauth` is runtime-warden's (reported).)*

- [x] **Step 1: Write the failing tests.** Generate an asymmetric key pair with `jose` in the test; serve its JWKS from a real ephemeral local HTTP server. Mint tokens with `jose.SignJWT`. Cases:
  1. **Metadata:** `GET /.well-known/oauth-protected-resource` (and the path-suffixed form for `/mcp` per RFC 9728 §3.1 — confirm which the spec requires) returns JSON that parses with `OAuthProtectedResourceMetadataSchema`, with `resource`, `authorization_servers`, `scopes_supported`, `bearer_methods_supported: ["header"]`. Served without auth.
  2. No token → 401 with `WWW-Authenticate: Bearer resource_metadata="<metadata url>"`.
  3. Valid token (correct `iss`, `aud` = resource, scopes, unexpired) → tool call succeeds, executor runs.
  4. **Confused deputy:** `aud` = a different resource → 401, executor not called.
  5. Wrong `iss` → 401. Expired → 401. `nbf` in the future → 401.
  6. **Algorithm attacks:** `alg: "none"` unsigned token → 401. HS256 token signed with the public key bytes as secret → 401. Token signed by a different key not in JWKS → 401.
  7. Missing required scope → 403 with `WWW-Authenticate: Bearer error="insufficient_scope", scope="…"`.
  8. JWKS server down → 401 (fail closed), not 500 and not allow.
  9. Custom `verifier` returning `AuthInfo` without `resource` → 401. With a mismatched `resource` → 401.
  10. **No leakage:** no 401/403 body or header contains the token string.
  11. `token` + `oauth` both set → startup throws.
  12. `resource` with `http://` scheme and a non-loopback hostname → startup throws (OAuth 2.1 requires HTTPS; loopback `http` allowed for dev).
  13. **RED-ON-CUT:** removing the `aud` check makes test 4 go green-for-the-attacker — verify by mutation, restore, record both runs in the report.
- [x] **Step 2:** Run, confirm FAIL.
- [x] **Step 3: Implement** as an `authenticate` function passed to `secureServe` (Task 4):
  - Extract bearer from the `Authorization` header only (never query string).
  - Built-in path: `jose.createRemoteJWKSet(new URL(jwksUri))` + `jose.jwtVerify(token, jwks, { issuer, audience: resource, algorithms, clockTolerance: 60 })`. Build `AuthInfo` from claims (`client_id`/`azp`, space-delimited `scope`, `exp`, `resource`).
  - Custom verifier path: call it, then enforce `AuthInfo.resource` equals `resource` (ignoring hash fragment) — reject when missing.
  - Enforce `requiredScopes` on both paths.
  - Pass `AuthInfo` into `transport.handleRequest(req, { authInfo })`. It must not flow into the executor.
  - Serve the metadata route before authentication.
  - Filter `algorithms` to asymmetric algorithms at startup; throw if the result is empty.
- [x] **Step 4:** `bun test packages/mcp-server` PASS. `tsc --noEmit` clean.
- [ ] **Step 5: Commit** `feat(mcp-server): OAuth 2.1 resource-server mode (RFC 9728, RFC 8707)`

---

### Task 6: `agent.serveMCP()` — mirror `serveA2A()`

**Files:**
- Modify: `packages/runtime/package.json` (add `@reactive-agents/mcp-server: 0.16.0`)
- Modify: `packages/runtime/src/reactive-agent.ts` (method next to `serveA2A()`, ~L977)
- Test: `packages/runtime/tests/mcp-server-wiring.test.ts`

**Interface produced:**

```ts
async serveMCP(options?: {
  readonly port?: number
  readonly description?: string
  readonly hostname?: string
  readonly token?: string
  readonly oauth?: McpOAuthOptions
  readonly name?: string
  readonly toolName?: string
  readonly path?: string
}): Promise<{ readonly port: number; readonly url: string; stop(): Promise<void> }>
```

Defaults match `serveA2A()`: `name = options.name ?? this._name ?? this.agentId`. `description` defaults to a generic "Runs the <name> agent on a task" string. Default port 3001 (A2A uses 3000 — avoid collision when both run).

*(Built 2026-11-30. Deviations: the `reactive-agent.ts` shell is LOC-pinned, so `serveA2A()`'s body moved verbatim to `packages/runtime/src/agent/serve-facade.ts` next to `serveMcpFacade`, and both class methods are one-line delegates; the shell went 1901 to 1847. The decline helper is `agent/decline-message.ts` (`declineMessage`), shared by `a2a-executor.ts` and the MCP executor, rather than a private method. No `oauth` option until Task 5. `serveMCP()` also forwards `allowedHosts`/`allowedOrigins` from Task 3. Option and handle types are exported as `ServeMcpOptions`/`ServeMcpHandle` (plus `ServeA2AOptions`/`ServeA2AHandle`).)*

- [x] **Step 1: Extract the shared failure-message logic.** `serveA2A()`'s executor computes the decline message (`result.error ?? abstention reason ?? output ?? 'Agent declined…'`) inline. Extract it to a private helper and use it from both methods. Two copies would drift.
- [x] **Step 2: Write the failing wiring test** (copy a working `.withTestScenario()` from `packages/runtime/tests`):
  1. **RED-ON-CUT:** an HTTP MCP client's `tools/call` runs the real agent and returns the scenario's answer.
  2. A declining run (`success: false`) → `isError: true` with the same message `serveA2A()` would produce.
  3. **No passthrough:** with `token` set, the agent run receives only the input — assert the token string appears nowhere in the run's captured messages/trace.
  4. `name` defaults to the `.withName()` value in `tools/list` title.
- [x] **Step 3:** Run, confirm FAIL (`agent.serveMCP is not a function`). *(4/4 failed with `TypeError: agent.serveMCP is not a function`.)*
- [x] **Step 4: Implement.** Pass the executor's `signal` into `run()` if `run()` accepts an abort signal; if not, do not add one — record the limitation (host cancellation doesn't stop the run) in the report and the docs. Match `serveA2A()`'s import style (static vs dynamic). *(`run()` takes no abort signal: the limitation is in the `serveMCP()` JSDoc and the changeset. Static imports, as `serveA2A()`.)*
- [x] **Step 5:** Prove red-on-cut: replace the executor body with a stub, confirm test 1 fails, restore byte-identical, confirm pass. Record both. *(Stub returning `"stub"`: tests 1-3 fail. A second mutation appended the token to the run input: the passthrough test fails with `Received: "LEAKED"`, because the test scenario answers LEAKED to any prompt containing the token. Both restored; 4/4 pass.)*
- [ ] **Step 6: Commit** `feat(runtime): add agent.serveMCP() to expose an agent to MCP hosts` *(parent commits)*

---

### Task 7: `rax serve --protocol mcp` (HTTP and stdio)

**Files:**
- Modify: `apps/cli/src/commands/serve.ts`
- Create: `apps/cli/src/commands/serve-mcp.ts`, `apps/cli/tests/serve-mcp.test.ts` (amended 2026-11-30, dx-warden)

**Done 2026-11-30 (dx-warden).** Also: `--port` with `--transport stdio` exits 2; MCP's default port is 3001 (as `agent.serveMCP()`); the stdio snippet replays the actual `rax serve` arguments with `--agent` made absolute; closing stdin exits 0. stdio reserves stdout by sending `process.stdout.write` and `console.log/info/debug` to stderr and handing the transport a stream on the real stdout. The stdio executor and tool description are local copies of the runtime's `declineMessage` and `defaultMcpDescription` (neither exported); follow-up for runtime-warden.

- [x] **Step 1: Flags.** `--protocol a2a|mcp` (default `a2a`) and `--transport http|stdio` (default `http`; `stdio` only valid with `mcp`). Reject invalid values with a message naming the valid options.
- [x] **Step 2: HTTP path.** Call `agent.serveMCP({ port, hostname, token })` with env vars `RA_MCP_HOST` / `RA_MCP_TOKEN` (no deprecated fallbacks — these are new). OAuth from the CLI is out of scope for this task: document that OAuth requires the programmatic API. Print the bound URL and the host config block:

```
MCP server listening on http://127.0.0.1:<port>/mcp

Add to your MCP host config:
  { "mcpServers": { "<name>": { "url": "http://127.0.0.1:<port>/mcp" } } }
```

- [x] **Step 3: stdio path.** Build the agent, `createAgentMcpServer(...)`, connect a `StdioServerTransport`. **stdout is the protocol channel:** every banner, log line, and warning goes to stderr. Verify the agent's own console output (status renderer, logging) does not write to stdout in this mode — if it does, disable it for stdio and record how. Print the stdio host config block to stderr:

```
{ "mcpServers": { "<name>": { "command": "rax", "args": ["serve", "--protocol", "mcp", "--transport", "stdio"] } } }
```

- [x] **Step 4: Help text** documents both flags and both env vars.
- [x] **Step 5: Manual verification.** *(2026-11-30: automated in `apps/cli/tests/serve-mcp.test.ts` with SDK clients only; no real host (Claude Desktop/Cursor) was tested. A mutation that leaves `console.log` on stdout turns both stdio tests red.)* HTTP: start with `--port 0`, connect a programmatic `StreamableHTTPClientTransport`, call the tool. stdio: spawn the command with the SDK's `StdioClientTransport`, call the tool, and confirm nothing non-JSON-RPC appeared on stdout. State plainly whether a real host (Claude Desktop/Cursor) was tested or only programmatic clients.
- [ ] **Step 6: Commit** `feat(cli): rax serve --protocol mcp over HTTP and stdio` *(parent commits)*

---

### Task 8: Changeset, docs, security guide

**Files:**
- Create: `.changeset/agent-as-mcp-server.md` (`@reactive-agents/mcp-server` minor, `@reactive-agents/runtime` minor, `@reactive-agents/runtime-shim` minor, `@reactive-agents/cli` minor)
- Modify: `packages/mcp-server/README.md`
- Modify: the serving/deploying docs page (`grep -rln "serveA2A\|rax serve" apps/docs/src/content/docs/`)

- [ ] **Step 1: Changeset** — describe `agent.serveMCP()`, the three auth tiers, `rax serve --protocol mcp`, and the `secureServe` authenticator hook.
- [ ] **Step 2: README + docs** must include:
  - Host config blocks for stdio and HTTP.
  - The three-tier auth table.
  - An OAuth example against a generic IdP (issuer + JWKS + resource), and an explicit statement that the IdP must mint tokens with `aud` = the `resource` URI (RFC 8707) — the most common deployment failure.
  - What RA does **not** do: host an authorization server, DCR, token exchange; TLS termination (deploy behind a TLS proxy; `resource` must be `https`).
  - Known limitations (e.g., cancellation, if Task 6 found `run()` has no signal).
- [ ] **Step 3: Gates:** `bun run docs:examples:check`, `bun run docs:sync:check`, `bun run release:dry 0.16.1` (new package must appear in the publish set).
- [ ] **Step 4: Commit** `docs(mcp-server): document serving an agent over MCP, including OAuth`

---

## Final review focus (for the whole-branch reviewer)

Run on the most capable model. In addition to the standard review, the reviewer must:
1. Walk every row of the Threat table and confirm a test pins it and the test goes red when the mitigation is removed.
2. Grep the branch for any path where the `Authorization` header or token value reaches the executor, logs, error bodies, or trace events.
3. Confirm every auth error path fails closed (exceptions, network failures, missing fields).
4. Confirm `secureServe`'s existing callers behave identically (A2A, health, judge-server, CLI suites green).
5. Live-verify: `agent.serveMCP()` with the `test` provider over HTTP with a static token, and with OAuth against a locally-served JWKS.

---

## Follow-ups (separate plans, not this branch)

- **MCP client OAuth** — now its own plan, `2026-09-17-mcp-client-oauth.md`, executed **before** this one. Its Task 1 fixture (local authorization server + JWKS + protected MCP server) should be reused by this plan's Task 5 tests instead of building a second one.
- **Tool-descriptor trust on the client** — pin MCP tool descriptions at registration and require re-consent when a remote server mutates them mid-session (tool poisoning / rug-pull). Belongs to the agentic-security track.
- **RFC 8693 Token Exchange** — only if Task 0 confirms it as a resource-server obligation.
- **Agentic security layer** — capability-scoped tool grants per sub-agent, tool-output sanitization, intent/goal-alignment checks on tool calls. Ranked #2 in the 2026-09-17 capability gap research; next plan after this one.

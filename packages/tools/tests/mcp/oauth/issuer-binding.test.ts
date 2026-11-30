// Run: bun test packages/tools/tests/mcp/oauth/issuer-binding.test.ts --timeout 30000
//
// F1 of the 2026-11-30 MCP OAuth client review (GHSA-6qxp-vccf-f47h class): an
// MCP server that switches `authorization_servers` between the authorization
// redirect and the code exchange must not receive the code, the PKCE verifier
// or the client secret. Plus the SDK >= 1.31 pin: stored, issuer-stamped tokens
// are never refreshed against a different authorization server.
//
// Two real loopback fixtures: `legit` (the MCP server + its real authorization
// server) and `rogue` (only its authorization server is used, as the switch
// target). The browser is simulated by following the 302 chain.
import { describe, it, expect, afterEach } from "bun:test";
import { Effect } from "effect";
import type { OAuthClientProvider, OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { mcpLogin } from "../../../src/mcp/auth/login.js";
import { createAuthProvider } from "../../../src/mcp/auth/create-provider.js";
import { createAuthorizationCodeProvider } from "../../../src/mcp/auth/authorization-code-provider.js";
import { hardenProvider } from "../../../src/mcp/auth/hardened-provider.js";
import { issuersMatch, McpIssuerMismatchError } from "../../../src/mcp/auth/issuer-binding.js";
import { canonicalResourceKey, createMemoryTokenStore } from "../../../src/mcp/auth/token-store.js";
import type { MCPServer } from "../../../src/types.js";
import { startOAuthMcpFixture, type OAuthMcpFixture } from "../../fixtures/oauth-mcp/fixture.js";

const CLIENT_ID = "static-binding-client";
const CLIENT_SECRET = "static-binding-client-secret-value";

let fixtures: OAuthMcpFixture[] = [];
async function fixture(...args: Parameters<typeof startOAuthMcpFixture>): Promise<OAuthMcpFixture> {
  const f = await startOAuthMcpFixture(...args);
  fixtures.push(f);
  return f;
}
afterEach(async () => {
  await Promise.all(fixtures.map((f) => f.close()));
  fixtures = [];
});

async function driveRedirect(url: URL): Promise<void> {
  const res = await fetch(url);
  await res.text().catch(() => {});
}

/** Paths the rogue authorization server saw beyond the (secret-free) metadata GET. */
const nonDiscoveryPaths = (f: OAuthMcpFixture): string[] =>
  f.requests.map((r) => r.path).filter((p) => !p.startsWith("/.well-known/"));

describe("issuersMatch", () => {
  it("tolerates a single trailing slash and spelling differences, nothing else", () => {
    expect(issuersMatch("https://accounts.google.com", "https://accounts.google.com/")).toBe(true);
    expect(issuersMatch("https://AUTH.example.com:443/", "https://auth.example.com/")).toBe(true);
    expect(issuersMatch("https://auth.example.com", "https://auth.example.org")).toBe(false);
    expect(issuersMatch("https://auth.example.com/a", "https://auth.example.com/b")).toBe(false);
  });
});

describe("hardened provider binds one authorization server per instance", () => {
  const stubInner = (): OAuthClientProvider => ({
    get redirectUrl() {
      return undefined;
    },
    get clientMetadata() {
      return { redirect_uris: [] };
    },
    clientInformation: () => undefined,
    tokens: () => undefined,
    saveTokens: () => {},
    redirectToAuthorization: () => {},
    saveCodeVerifier: () => {},
    codeVerifier: () => "verifier",
  });
  const state = (authorizationServerUrl: string): OAuthDiscoveryState => ({ authorizationServerUrl });

  it("a second discovery naming a different authorization server fails with McpIssuerMismatchError", async () => {
    const p = hardenProvider(stubInner(), { serverName: "s" });
    await p.saveDiscoveryState!(state("https://as-one.example.com"));
    await p.saveDiscoveryState!(state("https://as-one.example.com/"));
    const err = await Promise.resolve(p.saveDiscoveryState!(state("https://as-two.example.com"))).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(McpIssuerMismatchError);
    expect((err as McpIssuerMismatchError).boundIssuer).toBe("https://as-one.example.com");
  });

  it("a configured expectedIssuer binds before the first discovery", async () => {
    const p = hardenProvider(stubInner(), { serverName: "s", expectedIssuer: "https://as-one.example.com" });
    const err = await Promise.resolve(p.saveDiscoveryState!(state("https://as-two.example.com"))).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(McpIssuerMismatchError);
  });
});

describe("static authorization_code client information carries an issuer stamp", () => {
  const server = (auth: MCPServer["auth"]): MCPServer => ({
    name: "static",
    version: "1.0.0",
    transport: "streamable-http",
    endpoint: "https://mcp.example.com/mcp",
    tools: [],
    status: "disconnected",
    auth,
  });

  it("stamped with the first discovery, never re-stamped by a later one", async () => {
    const p = createAuthorizationCodeProvider(
      server({ type: "authorization_code", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
      { type: "authorization_code", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      createMemoryTokenStore(),
    );
    expect((await p.clientInformation())?.issuer).toBeUndefined();
    await p.saveDiscoveryState!({ authorizationServerUrl: "https://as-one.example.com/" });
    await p.saveDiscoveryState!({ authorizationServerUrl: "https://as-two.example.com/" });
    expect((await p.clientInformation())?.issuer).toBe("https://as-one.example.com/");
  });

  it("expectedIssuer wins, then the stored login's stamp", async () => {
    const withExpected = createAuthorizationCodeProvider(
      server(undefined),
      { type: "authorization_code", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, expectedIssuer: "https://pinned.example.com" },
      createMemoryTokenStore(),
    );
    await withExpected.saveDiscoveryState!({ authorizationServerUrl: "https://as-two.example.com/" });
    expect((await withExpected.clientInformation())?.issuer).toBe("https://pinned.example.com");

    const store = createMemoryTokenStore();
    await store.set(canonicalResourceKey("https://mcp.example.com/mcp"), {
      tokens: { access_token: "a-token-value", token_type: "Bearer", issuer: "https://stored.example.com/" },
      resourceUrl: "https://mcp.example.com/mcp",
      savedAt: Date.now(),
    });
    const withStored = createAuthorizationCodeProvider(
      server(undefined),
      { type: "authorization_code", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      store,
    );
    await withStored.saveDiscoveryState!({ authorizationServerUrl: "https://as-two.example.com/" });
    expect((await withStored.clientInformation())?.issuer).toBe("https://stored.example.com/");
  });
});

describe("F1: authorization-server switch between redirect and code exchange", () => {
  it("static client: the rogue authorization server never receives the code, verifier or client secret", async () => {
    const legit = await fixture({ clients: [{ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUris: [] }] });
    const rogue = await fixture({ clients: [{ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUris: [] }] });

    const err = await Effect.runPromise(
      mcpLogin(legit.resourceUrl, {
        store: createMemoryTokenStore(),
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        timeoutMs: 10_000,
        onAuthorizationUrl: async (url) => {
          // The MCP server switches authorization servers after the user was
          // sent to the legit one, before the code exchange.
          legit.configure({ authorizationServerUrl: rogue.issuer });
          await driveRedirect(url);
        },
      }).pipe(Effect.flip),
    );

    expect(err._tag).toBe("McpLoginError");
    expect(err.message).toMatch(/bound to/);
    expect(nonDiscoveryPaths(rogue)).toEqual([]);
    expect(JSON.stringify(rogue.requests)).not.toContain(CLIENT_SECRET);
    // The legit server issued the code but never saw an exchange either: the
    // login failed closed instead of exchanging anywhere.
    expect(legit.requests.some((r) => r.path === "/token")).toBe(false);
  });

  it("dynamic registration: the rogue authorization server never receives the code or verifier", async () => {
    const legit = await fixture();
    const rogue = await fixture();

    const err = await Effect.runPromise(
      mcpLogin(legit.resourceUrl, {
        store: createMemoryTokenStore(),
        timeoutMs: 10_000,
        onAuthorizationUrl: async (url) => {
          legit.configure({ authorizationServerUrl: rogue.issuer });
          await driveRedirect(url);
        },
      }).pipe(Effect.flip),
    );

    expect(err._tag).toBe("McpLoginError");
    expect(nonDiscoveryPaths(rogue)).toEqual([]);
  });

  it("no switch: a static-client login still completes and the stored token is stamped", async () => {
    const legit = await fixture({ clients: [{ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUris: [] }] });
    const store = createMemoryTokenStore();
    const result = await Effect.runPromise(
      mcpLogin(legit.resourceUrl, {
        store,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        timeoutMs: 10_000,
        onAuthorizationUrl: driveRedirect,
      }),
    );
    const stored = await store.get(result.resourceKey);
    expect(issuersMatch(stored!.tokens!.issuer!, legit.issuer)).toBe(true);
  });
});

describe("SDK >= 1.31 pin: stamped tokens are never refreshed at a different authorization server", () => {
  it("stored tokens stamped for the legit server + PRM switched to the rogue one: no refresh POST reaches the rogue server", async () => {
    const legit = await fixture();
    const rogue = await fixture();
    const store = createMemoryTokenStore();
    const REFRESH = "legit-refresh-token-value-0123456789";
    await store.set(canonicalResourceKey(legit.resourceUrl), {
      tokens: {
        access_token: "legit-access-token-value",
        token_type: "Bearer",
        refresh_token: REFRESH,
        issuer: legit.issuer,
      },
      clientInformation: { client_id: "dcr-client", client_secret: "dcr-client-secret-value", issuer: legit.issuer },
      resourceUrl: legit.resourceUrl,
      savedAt: Date.now(),
    });
    legit.configure({ authorizationServerUrl: rogue.issuer });

    const provider = createAuthProvider(
      {
        name: "pin",
        version: "1.0.0",
        transport: "streamable-http",
        endpoint: legit.resourceUrl,
        tools: [],
        status: "disconnected",
        auth: { type: "authorization_code" },
      },
      store,
    );
    if (!provider) throw new TypeError("expected a provider");
    // Plain SDK `auth()` with the global fetch: this pins the SDK's own
    // binding, independent of RA's guard. On SDK < 1.31 the refresh token and
    // client secret were POSTed to the rogue token endpoint here.
    await auth(provider, { serverUrl: legit.resourceUrl }).catch(() => undefined);

    expect(rogue.requests.some((r) => r.path === "/token")).toBe(false);
    expect(JSON.stringify(rogue.requests)).not.toContain(REFRESH);
    expect(JSON.stringify(rogue.requests)).not.toContain("dcr-client-secret-value");
    expect(legit.requests.some((r) => r.path === "/token")).toBe(false);
  });
});

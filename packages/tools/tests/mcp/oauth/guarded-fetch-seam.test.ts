// Run: bun test packages/tools/tests/mcp/oauth/guarded-fetch-seam.test.ts --timeout 20000
//
// Seam pins for the 2026-11-30 MCP OAuth client review:
// - F5: isHttpsOrLoopback fails closed on a string that is not a URL.
// - F7: the bracketed IPv6 loopback "[::1]" (what WHATWG URL.hostname returns)
//   counts as loopback, for discovered endpoints and the MCP endpoint itself.
// - F6: discovery/token requests go through createGuardedAuthFetch (https or
//   loopback, no private/link-local/metadata targets, redirects not followed),
//   and mcpLogin uses it: a malicious PRM naming 169.254.169.254 is never fetched.
// No real network: unit tests use a recording stub fetch; the end-to-end test
// uses the loopback fixture and a globalThis.fetch spy that answers 169.254.x
// itself, so even a regression would not reach the network.
import { describe, it, expect, afterEach } from "bun:test";
import { Effect } from "effect";
import { isHttpsOrLoopback } from "../../../src/mcp/auth/hardened-provider.js";
import { validateAuthEndpointIsHttps } from "../../../src/mcp/mcp-client.js";
import {
  createGuardedAuthFetch,
  guardedAuthFetchFor,
  McpAuthFetchRefusedError,
} from "../../../src/mcp/auth/guarded-fetch.js";
import { mcpLogin } from "../../../src/mcp/auth/login.js";
import { createMemoryTokenStore } from "../../../src/mcp/auth/token-store.js";
import { startOAuthMcpFixture, type OAuthMcpFixture } from "../../fixtures/oauth-mcp/fixture.js";

describe("isHttpsOrLoopback (F5, F7)", () => {
  it("a string that does not parse as a URL is not secure", () => {
    expect(isHttpsOrLoopback("not a url")).toBe(false);
    expect(isHttpsOrLoopback("")).toBe(false);
  });

  it("bracketed IPv6 loopback is loopback; other plaintext hosts are not", () => {
    expect(isHttpsOrLoopback("http://[::1]:8080/token")).toBe(true);
    expect(isHttpsOrLoopback("http://127.0.0.1:8080/token")).toBe(true);
    expect(isHttpsOrLoopback("http://localhost/token")).toBe(true);
    expect(isHttpsOrLoopback("http://example.com/token")).toBe(false);
    expect(isHttpsOrLoopback("https://example.com/token")).toBe(true);
  });

  it("the MCP-endpoint HTTPS check accepts http://[::1]", () => {
    expect(() => validateAuthEndpointIsHttps("v6", "http://[::1]:3000/mcp")).not.toThrow();
    expect(() => validateAuthEndpointIsHttps("plain", "http://example.com/mcp")).toThrow(/HTTPS/);
  });
});

interface Call {
  readonly url: string;
  readonly redirect: RequestRedirect | undefined;
}

function recordingFetch(): { calls: Call[]; fetch: (url: string | URL, init?: RequestInit) => Promise<Response> } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url: String(url), redirect: init?.redirect });
      return new Response("{}", { status: 200 });
    },
  };
}

async function refusal(p: Promise<Response>): Promise<McpAuthFetchRefusedError> {
  const outcome = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(typeof outcome === "object" && outcome !== null && "_tag" in outcome && outcome._tag === "McpAuthFetchRefusedError")) {
    throw new TypeError(`expected a McpAuthFetchRefusedError, got ${String(outcome)}`);
  }
  return outcome as McpAuthFetchRefusedError;
}

describe("createGuardedAuthFetch (F6)", () => {
  const TRUSTED = "https://mcp.example.com/mcp";

  it("the configured MCP endpoint's origin passes through unchanged", async () => {
    const rec = recordingFetch();
    const guarded = createGuardedAuthFetch(TRUSTED, rec.fetch);
    await guarded("https://mcp.example.com/.well-known/oauth-protected-resource", { redirect: "follow" });
    expect(rec.calls).toEqual([
      { url: "https://mcp.example.com/.well-known/oauth-protected-resource", redirect: "follow" },
    ]);
  });

  it("a public https authorization server is fetched with redirects not followed", async () => {
    const rec = recordingFetch();
    const guarded = createGuardedAuthFetch(TRUSTED, rec.fetch);
    await guarded("https://auth.example.com/.well-known/oauth-authorization-server");
    await guarded("https://auth.example.com/revoke", { method: "POST", redirect: "error" });
    await guarded("https://auth.example.com/token", { method: "POST", redirect: "follow" });
    expect(rec.calls.map((c) => c.redirect)).toEqual(["manual", "error", "manual"]);
  });

  it("refuses metadata, link-local, private and plaintext targets without sending anything", async () => {
    const rec = recordingFetch();
    const guarded = createGuardedAuthFetch(TRUSTED, rec.fetch);
    const refused = [
      "http://169.254.169.254/latest/meta-data/",
      "https://169.254.169.254/.well-known/oauth-authorization-server",
      "https://[fe80::1]/x",
      "https://[::ffff:169.254.169.254]/x",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://10.0.0.5/.well-known/oauth-authorization-server",
      "https://192.168.1.10/x",
      "https://[fd00::1]/x",
      "http://auth.example.com/.well-known/oauth-authorization-server",
      "not a url",
    ];
    for (const url of refused) {
      const err = await refusal(guarded(url));
      expect(err.message).toContain("refused");
    }
    expect(rec.calls).toEqual([]);
  });

  it("loopback targets are allowed only when the MCP endpoint itself is loopback", async () => {
    const remote = recordingFetch();
    const fromRemote = createGuardedAuthFetch(TRUSTED, remote.fetch);
    for (const url of ["http://127.0.0.1:9000/token", "http://[::1]:9000/token", "http://localhost:9000/token"]) {
      const err = await refusal(fromRemote(url));
      expect(err.reason).toMatch(/loopback/);
    }
    expect(remote.calls).toEqual([]);

    const local = recordingFetch();
    const fromLocal = createGuardedAuthFetch("http://127.0.0.1:8000/mcp", local.fetch);
    await fromLocal("http://127.0.0.1:9000/.well-known/oauth-authorization-server");
    await fromLocal("http://[::1]:9000/token");
    expect(local.calls.map((c) => c.redirect)).toEqual(["manual", "manual"]);
  });

  it("guardedAuthFetchFor applies only to RA-built (hardened) providers", () => {
    expect(guardedAuthFetchFor(TRUSTED, undefined)).toBeUndefined();
    const callerProvider = {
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
      codeVerifier: () => "v",
    };
    expect(guardedAuthFetchFor(TRUSTED, callerProvider)).toBeUndefined();
    expect(typeof guardedAuthFetchFor(TRUSTED, { ...callerProvider, redactSecrets: (m: string) => m })).toBe(
      "function",
    );
  });
});

describe("mcpLogin discovery goes through the guard (F6, end to end)", () => {
  let fixtures: OAuthMcpFixture[] = [];
  const realFetch = globalThis.fetch;
  afterEach(async () => {
    globalThis.fetch = realFetch;
    await Promise.all(fixtures.map((f) => f.close()));
    fixtures = [];
  });

  it("a protected-resource document naming 169.254.169.254 never causes a request there", async () => {
    const f = await startOAuthMcpFixture();
    fixtures.push(f);
    f.configure({ authorizationServerUrl: "http://169.254.169.254/latest" });
    const metadataHits: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("169.254.169.254")) {
        metadataHits.push(url);
        return new Response("Not Found", { status: 404 });
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const err = await Effect.runPromise(
      mcpLogin(f.resourceUrl, { store: createMemoryTokenStore(), timeoutMs: 2000, onAuthorizationUrl: () => {} }).pipe(
        Effect.flip,
      ),
    );
    expect(metadataHits).toEqual([]);
    expect(err._tag).toBe("McpLoginError");
    expect(err.message).toMatch(/refused/);
  });
});

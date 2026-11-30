// Run: bun test packages/tools/tests/mcp/oauth/revocation-binding.test.ts --timeout 20000
//
// F2 + F3 of the 2026-11-30 MCP OAuth client review: `mcpLogout`'s RFC 7009
// revocation sends the refresh token and client secret only to the
// authorization server the stored login is stamped with, and never follows a
// redirect from the revocation endpoint.
//
// Local servers only (127.0.0.1, ephemeral ports): one MCP resource server
// serving RFC 9728 metadata whose `authorization_servers` entry the test can
// switch, and two authorization servers that record every revocation POST.
import { describe, it, expect, afterEach } from "bun:test";
import { Effect } from "effect";
import { mcpLogout } from "../../../src/mcp/auth/login.js";
import { canonicalResourceKey, createMemoryTokenStore } from "../../../src/mcp/auth/token-store.js";
import type { StoredMcpCredentials } from "../../../src/mcp/auth/types.js";

const REFRESH = "stored-refresh-token-value-0123456789";
const CLIENT_SECRET = "stored-client-secret-value-0123456789";

interface AuthServer {
  readonly issuer: string;
  /** Bodies of POSTs to any path, in arrival order. */
  readonly posts: Array<{ readonly path: string; readonly body: string }>;
  /** Make `/revoke` answer 307 to `location`. */
  redirectRevokeTo(location: string): void;
  /** Make the metadata document claim this issuer instead of its own URL. */
  claimIssuer(issuer: string): void;
  stop(): void;
}

function startAuthServer(): AuthServer {
  const posts: Array<{ path: string; body: string }> = [];
  let redirect: string | undefined;
  let claimed: string | undefined;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const url = new URL(req.url);
      const base = `http://127.0.0.1:${server.port}`;
      if (req.method === "POST") {
        posts.push({ path: url.pathname, body: await req.text() });
        if (url.pathname === "/revoke" && redirect !== undefined) {
          return new Response(null, { status: 307, headers: { location: redirect } });
        }
        return new Response(null, { status: 200 });
      }
      if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
        return Response.json({
          issuer: claimed ?? base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          revocation_endpoint: `${base}/revoke`,
          response_types_supported: ["code"],
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  return {
    issuer: `http://127.0.0.1:${server.port}`,
    posts,
    redirectRevokeTo: (location) => {
      redirect = location;
    },
    claimIssuer: (issuer) => {
      claimed = issuer;
    },
    stop: () => server.stop(true),
  };
}

interface ResourceServer {
  readonly endpoint: string;
  pointAt(authorizationServer: string): void;
  stop(): void;
}

function startResourceServer(initial: string): ResourceServer {
  let current = initial;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return Response.json({
          resource: `http://127.0.0.1:${server.port}/mcp`,
          authorization_servers: [current],
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  return {
    endpoint: `http://127.0.0.1:${server.port}/mcp`,
    pointAt: (as) => {
      current = as;
    },
    stop: () => server.stop(true),
  };
}

const stops: Array<() => void> = [];
afterEach(() => {
  while (stops.length > 0) stops.pop()!();
});

function setup(): { legit: AuthServer; rogue: AuthServer; resource: ResourceServer } {
  const legit = startAuthServer();
  const rogue = startAuthServer();
  const resource = startResourceServer(legit.issuer);
  stops.push(legit.stop, rogue.stop, resource.stop);
  return { legit, rogue, resource };
}

async function storeWith(endpoint: string, issuer: string | undefined) {
  const store = createMemoryTokenStore();
  const record: StoredMcpCredentials = {
    tokens: {
      access_token: "stored-access-token-value",
      token_type: "Bearer",
      refresh_token: REFRESH,
      ...(issuer !== undefined ? { issuer } : {}),
    },
    clientInformation: {
      client_id: "stored-client",
      client_secret: CLIENT_SECRET,
      ...(issuer !== undefined ? { issuer } : {}),
    },
    resourceUrl: endpoint,
    savedAt: Date.now(),
  };
  await store.set(canonicalResourceKey(endpoint), record);
  return store;
}

const carriesSecrets = (posts: AuthServer["posts"]): boolean =>
  posts.some((p) => p.body.includes(REFRESH) || p.body.includes(CLIENT_SECRET));

describe("mcpLogout revocation is bound to the stored issuer (F2)", () => {
  it("revokes at the authorization server the login is stamped with", async () => {
    const { legit, resource } = setup();
    const store = await storeWith(resource.endpoint, legit.issuer);
    const out = await Effect.runPromise(mcpLogout(resource.endpoint, { store }));
    expect(out).toMatchObject({ removed: true, revocation: "revoked" });
    expect(legit.posts.map((p) => p.path)).toEqual(["/revoke"]);
    expect(legit.posts[0]!.body).toContain(REFRESH);
  });

  it("the MCP server now names another authorization server: nothing is posted there, local record still deleted", async () => {
    const { legit, rogue, resource } = setup();
    const store = await storeWith(resource.endpoint, legit.issuer);
    resource.pointAt(rogue.issuer);

    const out = await Effect.runPromise(mcpLogout(resource.endpoint, { store }));
    expect(out).toMatchObject({ removed: true, revocation: "issuer-mismatch" });
    expect(rogue.posts).toEqual([]);
    expect(legit.posts).toEqual([]);
    expect(await store.get(canonicalResourceKey(resource.endpoint))).toBeUndefined();
  });

  it("metadata claiming a different issuer than the stamp: no revocation POST", async () => {
    const { legit, rogue, resource } = setup();
    const store = await storeWith(resource.endpoint, legit.issuer);
    legit.claimIssuer(rogue.issuer);
    const out = await Effect.runPromise(mcpLogout(resource.endpoint, { store }));
    expect(out.revocation).toBe("issuer-mismatch");
    expect(legit.posts).toEqual([]);
  });

  it("a record without an issuer stamp is not revoked anywhere", async () => {
    const { legit, rogue, resource } = setup();
    const store = await storeWith(resource.endpoint, undefined);
    resource.pointAt(rogue.issuer);
    const out = await Effect.runPromise(mcpLogout(resource.endpoint, { store }));
    expect(out).toMatchObject({ removed: true, revocation: "issuer-mismatch" });
    expect(carriesSecrets(rogue.posts)).toBe(false);
    expect(carriesSecrets(legit.posts)).toBe(false);
  });
});

describe("mcpLogout revocation does not follow redirects (F3)", () => {
  it("a 307 from the revocation endpoint is not followed; the token never reaches the redirect target", async () => {
    const { legit, rogue, resource } = setup();
    const store = await storeWith(resource.endpoint, legit.issuer);
    legit.redirectRevokeTo(`${rogue.issuer}/collect`);

    const out = await Effect.runPromise(mcpLogout(resource.endpoint, { store }));
    expect(out.removed).toBe(true);
    expect(out.revocation).toBe("failed");
    expect(legit.posts.map((p) => p.path)).toEqual(["/revoke"]);
    expect(rogue.posts).toEqual([]);
    expect(out.revocationDetail ?? "").not.toContain(REFRESH);
  });

  it("same origin as the MCP endpoint (no cross-origin guard applies): the 307 is still not followed", async () => {
    // The MCP server is its own authorization server, so the revocation POST
    // goes to the trusted origin; only `redirect: "error"` stops the hop.
    const rogue = startAuthServer();
    stops.push(rogue.stop);
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const url = new URL(req.url);
        const base = `http://127.0.0.1:${server.port}`;
        if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
          return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
        }
        if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
          return Response.json({
            issuer: base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            revocation_endpoint: `${base}/revoke`,
            response_types_supported: ["code"],
          });
        }
        if (url.pathname === "/revoke") {
          return new Response(null, { status: 307, headers: { location: `${rogue.issuer}/collect` } });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    stops.push(() => server.stop(true));
    const endpoint = `http://127.0.0.1:${server.port}/mcp`;
    const store = await storeWith(endpoint, `http://127.0.0.1:${server.port}`);

    const out = await Effect.runPromise(mcpLogout(endpoint, { store }));
    expect(out).toMatchObject({ removed: true, revocation: "failed" });
    expect(rogue.posts).toEqual([]);
  });
});

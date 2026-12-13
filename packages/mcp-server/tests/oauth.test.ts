import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Client,
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  LATEST_PROTOCOL_VERSION,
  PROTOCOL_VERSION_META_KEY,
  StreamableHTTPClientTransport,
  type CallToolResult,
} from "@modelcontextprotocol/client";
import { OAuthProtectedResourceMetadataSchema } from "@modelcontextprotocol/core";
import {
  exportJWK,
  exportSPKI,
  generateKeyPair,
  SignJWT,
  UnsecuredJWT,
  type CryptoKey,
  type JWK,
  type JWTPayload,
} from "jose";
import {
  serveAgentMcpHttp,
  type AgentExecutor,
  type AgentMcpHttpServer,
  type McpOAuthOptions,
  type ServeAgentMcpHttpOptions,
} from "../src/index.js";

// Security properties are pinned with real signed JWTs and a real JWKS served over
// HTTP from 127.0.0.1. No verifier is mocked except where the custom-verifier path
// itself is under test.

const RESOURCE = "https://agents.example.com/mcp";
const ISSUER = "https://auth.example.com";
const SCOPE = "agent:run";
const METADATA_URL = "https://agents.example.com/.well-known/oauth-protected-resource/mcp";
const KID = "test-key-1";

let signingKey: CryptoKey;
let rogueKey: CryptoKey;
let publicPem: string;
let jwks: { keys: JWK[] };
let jwksServer: Server;
let jwksUri: string;

const servers: AgentMcpHttpServer[] = [];
const clients: Client[] = [];
const extraHttpServers: Server[] = [];

/** Records each executor call so tests can assert it never ran. */
const calls: { input: string; contextKeys: string[] }[] = [];
const echo: AgentExecutor = async (input, context) => {
  calls.push({ input, contextKeys: Object.keys(context) });
  return { output: `echo: ${input}`, success: true };
};

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

/** A JWKS endpoint on 127.0.0.1 serving `body` at `/jwks`. */
function jwksHttpServer(body: { keys: JWK[] }): Server {
  return createServer((req, res) => {
    if (req.url !== "/jwks") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
}

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  signingKey = pair.privateKey;
  publicPem = await exportSPKI(pair.publicKey);
  rogueKey = (await generateKeyPair("RS256")).privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: KID, alg: "RS256", use: "sig" }] };
  jwksServer = jwksHttpServer(jwks);
  jwksUri = `http://127.0.0.1:${await listen(jwksServer)}/jwks`;
});

afterAll(async () => {
  await close(jwksServer);
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) await server.stop();
  for (const server of extraHttpServers.splice(0)) await close(server);
  calls.splice(0);
});

function oauth(overrides: Partial<McpOAuthOptions> = {}): McpOAuthOptions {
  return { resource: RESOURCE, authorizationServers: [ISSUER], jwksUri, requiredScopes: [SCOPE], ...overrides };
}

async function start(overrides: Partial<ServeAgentMcpHttpOptions> = {}): Promise<AgentMcpHttpServer> {
  const server = await serveAgentMcpHttp({
    name: "oauth-agent",
    description: "Echoes the input",
    executor: echo,
    port: 0,
    oauth: oauth(),
    ...overrides,
  });
  servers.push(server);
  return server;
}

interface MintOptions {
  readonly claims?: JWTPayload;
  readonly iss?: string;
  readonly aud?: string;
  readonly exp?: number;
  readonly nbf?: number;
  readonly key?: CryptoKey;
}

const now = (): number => Math.floor(Date.now() / 1000);

function mint(options: MintOptions = {}): Promise<string> {
  const jwt = new SignJWT({ scope: SCOPE, client_id: "test-client", ...options.claims })
    .setProtectedHeader({ alg: "RS256", kid: KID })
    .setIssuer(options.iss ?? ISSUER)
    .setAudience(options.aud ?? RESOURCE)
    .setIssuedAt()
    .setExpirationTime(options.exp ?? now() + 300);
  if (options.nbf !== undefined) jwt.setNotBefore(options.nbf);
  return jwt.sign(options.key ?? signingKey);
}

const MCP_V2_PROTOCOL_VERSION = "2026-07-28";

/** A raw MCP v2 tools/call POST with the headers the test controls. */
function rawCall(url: string, headers: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_V2_PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": "run_agent",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "run_agent",
        arguments: { input: "hello" },
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: MCP_V2_PROTOCOL_VERSION,
          [CLIENT_INFO_META_KEY]: { name: "oauth-test", version: "0.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

/** Every header and the body, for leak checks. */
async function dump(res: Response): Promise<string> {
  return [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n") + "\n" + (await res.text());
}

/** Asserts a 401 with the RFC 9728 challenge, no token leak, and no executor run. */
async function expectRejected401(res: Response, token: string): Promise<void> {
  expect(res.status).toBe(401);
  expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${METADATA_URL}"`);
  expect(await dump(res)).not.toContain(token);
  expect(calls).toHaveLength(0);
}

function textOf(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

describe("serveAgentMcpHttp oauth: protected resource metadata (RFC 9728)", () => {
  test("served without auth at the path-suffixed and root well-known URIs", async () => {
    const server = await start();
    const origin = `http://127.0.0.1:${server.port}`;
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const res = await fetch(`${origin}${path}`);
      expect(res.status).toBe(200);
      const metadata = OAuthProtectedResourceMetadataSchema.parse(await res.json());
      expect(metadata.resource).toBe(RESOURCE);
      expect(metadata.authorization_servers).toEqual([ISSUER]);
      expect(metadata.scopes_supported).toEqual([SCOPE]);
      expect(metadata.bearer_methods_supported).toEqual(["header"]);
    }
  });
});

describe("serveAgentMcpHttp oauth: authentication", () => {
  test("no token: 401 with resource_metadata and scope in the challenge", async () => {
    const server = await start();
    const res = await rawCall(server.url, {});
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA_URL}", scope="${SCOPE}"`);
    expect(calls).toHaveLength(0);
  });

  test("offline_access is never put in the challenge scope", async () => {
    const server = await start({ oauth: oauth({ requiredScopes: [SCOPE, "offline_access"] }) });
    const res = await rawCall(server.url, {});
    expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA_URL}", scope="${SCOPE}"`);
  });

  // RED-ON-CUT (positive control): a valid token reaches the executor through a real MCP client.
  test("a valid token: the tool call reaches the executor, which gets no auth data", async () => {
    const server = await start();
    const token = await mint();
    const client = new Client({ name: "oauth-test", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: bearer(token) } }));
    clients.push(client);
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "ping" } })) as CallToolResult;
    expect(textOf(result)).toBe("echo: ping");
    // No passthrough: the executor sees the caller's input and an abort signal, nothing else.
    expect(calls).toEqual([{ input: "ping", contextKeys: ["signal"] }]);
    expect(JSON.stringify(process.env)).not.toContain(token);
  });

  // RED-ON-CUT: removing the audience check lets a token minted for another resource in.
  test("confused deputy: a token minted for another resource gets 401", async () => {
    const server = await start();
    const token = await mint({ aud: "https://other.example.com/mcp" });
    await expectRejected401(await rawCall(server.url, bearer(token)), token);
  });

  test("wrong issuer, expired and not-yet-valid tokens get 401", async () => {
    const server = await start();
    for (const token of [
      await mint({ iss: "https://evil.example.com" }),
      await mint({ exp: now() - 3600 }),
      await mint({ nbf: now() + 3600 }),
    ]) {
      await expectRejected401(await rawCall(server.url, bearer(token)), token);
    }
  });

  test("a token with no exp gets 401", async () => {
    const server = await start();
    const token = await new SignJWT({ scope: SCOPE })
      .setProtectedHeader({ alg: "RS256", kid: KID })
      .setIssuer(ISSUER)
      .setAudience(RESOURCE)
      .sign(signingKey);
    await expectRejected401(await rawCall(server.url, bearer(token)), token);
  });

  test("algorithm attacks: alg none, HS256 keyed with the public key, and a foreign key get 401", async () => {
    const server = await start();
    const claims = { scope: SCOPE, iss: ISSUER, aud: RESOURCE, exp: now() + 300 };
    const unsigned = new UnsecuredJWT(claims).encode();
    const hs256 = await new SignJWT(claims)
      .setProtectedHeader({ alg: "HS256", kid: KID })
      .sign(new TextEncoder().encode(publicPem));
    const foreign = await mint({ key: rogueKey });
    for (const token of [unsigned, hs256, foreign]) {
      await expectRejected401(await rawCall(server.url, bearer(token)), token);
    }
  });

  // RED-ON-CUT: removing the scope check lets a token without the required scope in.
  test("a token missing a required scope gets 403 insufficient_scope", async () => {
    const server = await start();
    const token = await mint({ claims: { scope: "agent:read" } });
    const res = await rawCall(server.url, bearer(token));
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer error="insufficient_scope", scope="${SCOPE}", resource_metadata="${METADATA_URL}"`,
    );
    expect(await dump(res)).not.toContain(token);
    expect(calls).toHaveLength(0);
  });

  test("scopes from an `scp` array claim are honored", async () => {
    const server = await start();
    const token = await mint({ claims: { scope: undefined, scp: [SCOPE] } });
    expect((await rawCall(server.url, bearer(token))).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  test("a token in the query string is refused, even a valid one", async () => {
    const server = await start();
    const token = await mint();
    const alone = await rawCall(`${server.url}?access_token=${token}`, {});
    expect(alone.status).toBe(400);
    expect(await dump(alone)).not.toContain(token);
    const withHeader = await rawCall(`${server.url}?access_token=${token}`, bearer(token));
    expect(withHeader.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  // RED-ON-CUT: requireAccessTokenType must reach jwtVerify's `typ` check.
  test("requireAccessTokenType: only typ at+jwt (or application/at+jwt) passes; off by default", async () => {
    const withTyp = (typ: string | undefined): Promise<string> => {
      const header = typ === undefined ? { alg: "RS256", kid: KID } : { alg: "RS256", kid: KID, typ };
      return new SignJWT({ scope: SCOPE })
        .setProtectedHeader(header)
        .setIssuer(ISSUER)
        .setAudience(RESOURCE)
        .setExpirationTime(now() + 300)
        .sign(signingKey);
    };
    const strict = await start({ oauth: oauth({ requireAccessTokenType: true }) });
    for (const token of [await withTyp(undefined), await withTyp("JWT")]) {
      await expectRejected401(await rawCall(strict.url, bearer(token)), token);
    }
    expect((await rawCall(strict.url, bearer(await withTyp("at+jwt")))).status).toBe(200);
    expect((await rawCall(strict.url, bearer(await withTyp("application/at+jwt")))).status).toBe(200);
    const byDefault = await start();
    expect((await rawCall(byDefault.url, bearer(await withTyp("JWT")))).status).toBe(200);
  });

  test("JWKS unreachable: fails closed with 401", async () => {
    const down = jwksHttpServer(jwks);
    const port = await listen(down);
    await close(down);
    const server = await start({ oauth: oauth({ jwksUri: `http://127.0.0.1:${port}/jwks` }) });
    const token = await mint();
    await expectRejected401(await rawCall(server.url, bearer(token)), token);
  });
});

describe("serveAgentMcpHttp oauth: custom verifier", () => {
  /** A verifier returning AuthInfo for `resource`; `expiresAt: "none"` omits the field. */
  const info = (resource: URL | undefined, expiresAt: number | "none" = now() + 300) => ({
    verifyAccessToken: async (token: string) => ({
      token,
      clientId: "c",
      scopes: [SCOPE],
      resource,
      ...(expiresAt === "none" ? {} : { expiresAt }),
    }),
  });

  test("a matching resource passes (control)", async () => {
    const server = await start({ oauth: oauth({ jwksUri: undefined, verifier: info(new URL(`${RESOURCE}#frag`)) }) });
    expect((await rawCall(server.url, bearer("opaque-token-1"))).status).toBe(200);
  });

  // RED-ON-CUT: a verifier result without expiresAt used to pass, so expiry was never checked.
  test("AuthInfo without expiresAt gets 401 unless allowTokensWithoutExpiry is set", async () => {
    const verifier = info(new URL(RESOURCE), "none");
    const strict = await start({ oauth: oauth({ jwksUri: undefined, verifier }) });
    await expectRejected401(await rawCall(strict.url, bearer("opaque-token-5")), "opaque-token-5");
    const lenient = await start({ oauth: oauth({ jwksUri: undefined, verifier, allowTokensWithoutExpiry: true }) });
    expect((await rawCall(lenient.url, bearer("opaque-token-6"))).status).toBe(200);
  });

  test("an expired AuthInfo gets 401", async () => {
    const server = await start({ oauth: oauth({ jwksUri: undefined, verifier: info(new URL(RESOURCE), now() - 3600) }) });
    await expectRejected401(await rawCall(server.url, bearer("opaque-token-7")), "opaque-token-7");
  });

  test("AuthInfo without resource gets 401 (fail closed)", async () => {
    const server = await start({ oauth: oauth({ jwksUri: undefined, verifier: info(undefined) }) });
    await expectRejected401(await rawCall(server.url, bearer("opaque-token-2")), "opaque-token-2");
  });

  test("AuthInfo with a mismatched resource gets 401", async () => {
    const server = await start({ oauth: oauth({ jwksUri: undefined, verifier: info(new URL("https://other.example.com/mcp")) }) });
    await expectRejected401(await rawCall(server.url, bearer("opaque-token-3")), "opaque-token-3");
  });

  test("a verifier that throws gets 401 and its message never reaches the client", async () => {
    const verifier = {
      verifyAccessToken: async (): Promise<never> => Promise.reject(new Error("introspection secret detail")),
    };
    const server = await start({ oauth: oauth({ jwksUri: undefined, verifier }) });
    const res = await rawCall(server.url, bearer("opaque-token-4"));
    expect(res.status).toBe(401);
    expect(await dump(res)).not.toContain("introspection secret detail");
  });
});

describe("serveAgentMcpHttp oauth: configuration", () => {
  const rejection = (overrides: Partial<ServeAgentMcpHttpOptions>): Promise<unknown> =>
    start(overrides).then(
      () => undefined,
      (e: unknown) => e,
    );

  test("token and oauth together are refused at startup", async () => {
    expect(await rejection({ token: "t" })).toMatchObject({ _tag: "McpServerConfigError" });
  });

  test("an http resource on a non-loopback host is refused; loopback http is allowed", async () => {
    expect(await rejection({ oauth: oauth({ resource: "http://agents.example.com/mcp" }) })).toMatchObject({
      _tag: "McpServerConfigError",
    });
    await start({ oauth: oauth({ resource: "http://localhost:3001/mcp" }) });
  });

  test("only symmetric or none algorithms is refused", async () => {
    expect(await rejection({ oauth: oauth({ algorithms: ["HS256", "none"] }) })).toMatchObject({
      _tag: "McpServerConfigError",
    });
  });

  test("neither jwksUri nor verifier, or both, is refused", async () => {
    expect(await rejection({ oauth: oauth({ jwksUri: undefined }) })).toMatchObject({ _tag: "McpServerConfigError" });
    const verifier = { verifyAccessToken: async (token: string) => ({ token, clientId: "c", scopes: [] }) };
    expect(await rejection({ oauth: oauth({ verifier }) })).toMatchObject({ _tag: "McpServerConfigError" });
  });

  test("requireAccessTokenType with a custom verifier is refused (it only checks JWT headers)", async () => {
    const verifier = { verifyAccessToken: async (token: string) => ({ token, clientId: "c", scopes: [] }) };
    expect(
      await rejection({ oauth: oauth({ jwksUri: undefined, verifier, requireAccessTokenType: true }) }),
    ).toMatchObject({ _tag: "McpServerConfigError" });
  });

  test("a non-loopback bind with oauth is allowed (secureServe's auth rule is satisfied)", async () => {
    const server = await start({ hostname: "0.0.0.0", allowedHosts: ["127.0.0.1"] });
    const url = `http://127.0.0.1:${server.port}/mcp`;
    expect((await rawCall(url, {})).status).toBe(401);
    expect((await rawCall(url, bearer(await mint()))).status).toBe(200);
  });
});

// Run: bun run repo test apps/cortex/server/tests/mcp-connect-config.test.ts
//
// The one saved-server -> connect request builder (services/mcp-connect-config.ts), and the proof
// that every Cortex connect path (probe/test, refresh, playground invoke) goes through it: a saved
// client_credentials server connects and answers on each path against the oauth-mcp fixture, and a
// refusal on any path comes back as the typed auth-required shape that makes the UI offer Sign in.
import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { createMemoryTokenStore, mcpLogout } from "@reactive-agents/tools";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import { toMcpConnectConfig } from "../services/mcp-connect-config.js";
import { discoverMcpTools } from "../services/mcp-discovery.js";
import { invokeCatalogTool } from "../services/tool-playground-invoke.js";
import { probeMcpServer, defaultMcpProbeDeps } from "../services/mcp-probe.js";
import { parseMcpAuthBody } from "../services/mcp-auth-config.js";
import { parseConfigBody } from "../services/mcp-config-import.js";

interface OAuthMcpFixture {
  readonly resourceUrl: string;
  close(): Promise<void>;
}
interface FixtureClient {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly redirectUris: readonly string[];
}
// Loaded by a computed path so the Cortex typecheck does not compile the tools package's fixture.
const FIXTURE_PATH = ["..", "..", "..", "..", "packages", "tools", "tests", "fixtures", "oauth-mcp", "fixture.ts"].join("/");
const { startOAuthMcpFixture } = (await import(FIXTURE_PATH)) as {
  startOAuthMcpFixture: (o?: { clients?: readonly FixtureClient[] }) => Promise<OAuthMcpFixture>;
};

let fixtures: OAuthMcpFixture[] = [];
let servers: Array<{ stop: (force: boolean) => void }> = [];
afterEach(async () => {
  await Promise.all(fixtures.map((f) => f.close()));
  for (const s of servers) s.stop(true);
  fixtures = [];
  servers = [];
});

const CLIENT = { clientId: "m2m-client", clientSecret: "m2m-correct-secret" };
const m2mFixture = async (): Promise<OAuthMcpFixture> => {
  const f = await startOAuthMcpFixture({ clients: [{ ...CLIENT, redirectUris: [] }] });
  fixtures.push(f);
  return f;
};
const freshDb = (): Database => {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
};

describe("toMcpConnectConfig", () => {
  it("carries every connection field, OAuth auth included", () => {
    const out = toMcpConnectConfig({
      name: "x",
      transport: "streamable-http",
      endpoint: "https://h/mcp",
      headers: { "X-Key": "k" },
      auth: { type: "client_credentials", clientId: "id", clientSecret: "secret" },
    });
    expect(out).toEqual({
      name: "x",
      transport: "streamable-http",
      endpoint: "https://h/mcp",
      headers: { "X-Key": "k" },
      auth: { type: "client_credentials", clientId: "id", clientSecret: "secret" },
    });
  });

  it("keeps `auth: false` (never reuse a stored login) and omits absent fields", () => {
    expect(toMcpConnectConfig({ name: "x", transport: "sse", endpoint: "http://h/sse", auth: false })).toEqual({ name: "x", transport: "sse", endpoint: "http://h/sse", auth: false });
    expect("auth" in toMcpConnectConfig({ name: "x", transport: "sse", endpoint: "http://h/sse" })).toBe(false);
  });

  it("infers the transport a saved config left out", () => {
    expect(toMcpConnectConfig({ name: "a", command: "bunx" }).transport).toBe("stdio");
    expect(toMcpConnectConfig({ name: "b", endpoint: "http://h/mcp" }).transport).toBe("streamable-http");
    expect(toMcpConnectConfig({ name: "c", endpoint: "http://h/sse" }).transport).toBe("sse");
    expect(toMcpConnectConfig({ name: "d" }).transport).toBeUndefined();
  });
});

describe("every connect path carries the saved auth", () => {
  it("discovery (Refresh tools) connects with a saved client_credentials login", async () => {
    const f = await m2mFixture();
    const tools = await discoverMcpTools({ name: "m2m", transport: "streamable-http", endpoint: f.resourceUrl, auth: { type: "client_credentials", ...CLIENT }, tokenStore: createMemoryTokenStore() });
    expect(tools.map((t) => t.toolName)).toEqual(["m2m/whoami"]);
  });

  it("probe/test connects with it too, and a wrong secret fails with a scrubbed message", async () => {
    const f = await m2mFixture();
    // A memory token store per config: no shared cached token, nothing written to the home login store.
    const ok = await probeMcpServer(
      { name: "m2m", transport: "streamable-http", endpoint: f.resourceUrl, auth: { type: "client_credentials", ...CLIENT }, tokenStore: createMemoryTokenStore() },
      defaultMcpProbeDeps,
      { alwaysCleanup: true },
    );
    expect(ok.ok).toBe(true);
    const bad = await probeMcpServer(
      {
        name: "m2m",
        transport: "streamable-http",
        endpoint: f.resourceUrl,
        auth: { type: "client_credentials", clientId: CLIENT.clientId, clientSecret: "wrong-secret-value" },
        tokenStore: createMemoryTokenStore(),
      },
      defaultMcpProbeDeps,
      { alwaysCleanup: true },
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).not.toContain("wrong-secret-value");
  });

  it("playground invoke connects with it and runs the MCP tool (it used to drop `auth`)", async () => {
    const f = await m2mFixture();
    const db = freshDb();
    insertMcpServer(db, "s1", { name: "m2m", transport: "streamable-http", endpoint: f.resourceUrl, auth: { type: "client_credentials", ...CLIENT } });
    replaceMcpCachedTools(db, "s1", [{ toolName: "m2m/whoami" }]);
    const res = await invokeCatalogTool(db, `mcp:s1:${encodeURIComponent("m2m/whoami")}`, {});
    // The saved config (JSON) cannot name a token store, so the grant's token lands in the default
    // one: remove that entry again.
    await Effect.runPromise(mcpLogout(f.resourceUrl));
    expect(res.ok).toBe(true);
    if (res.ok) expect(JSON.stringify(res.output.result)).toContain(CLIENT.clientId);
  });

  it("playground invoke on a server that answers 401 returns the auth-required shape", async () => {
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("unauthorized", { status: 401 }) });
    servers.push(srv);
    const db = freshDb();
    insertMcpServer(db, "s1", { name: "locked", transport: "streamable-http", endpoint: `http://127.0.0.1:${srv.port}/mcp` });
    const res = await invokeCatalogTool(db, `mcp:s1:${encodeURIComponent("locked/whoami")}`, {});
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.authRequired).toBe(true);
      expect(res.httpStatus).toBe(401);
      expect(res.error.startsWith("Sign-in required")).toBe(true);
    }
  });
});

describe("saved `auth` bodies", () => {
  it("accepts each storable OAuth type and `false`", () => {
    expect(parseMcpAuthBody({ type: "client_credentials", clientId: "a", clientSecret: "b", scope: "s", junk: 1 })).toEqual({ type: "client_credentials", clientId: "a", clientSecret: "b", scope: "s" });
    expect(parseMcpAuthBody({ type: "private_key_jwt", clientId: "a", privateKey: "pem", algorithm: "RS256", expectedIssuer: "https://i" })).toEqual({
      type: "private_key_jwt",
      clientId: "a",
      privateKey: "pem",
      algorithm: "RS256",
      expectedIssuer: "https://i",
    });
    expect(parseMcpAuthBody({ type: "authorization_code", clientId: "id", clientSecret: "sec", redirectPort: 8123, interactive: true, clientMetadataUrl: "https://m" })).toEqual({
      type: "authorization_code",
      clientId: "id",
      clientSecret: "sec",
      clientMetadataUrl: "https://m",
      interactive: true,
      redirectPort: 8123,
    });
    expect(parseMcpAuthBody({ type: "authorization_code" })).toEqual({ type: "authorization_code" });
    expect(parseMcpAuthBody(false)).toBe(false);
    expect(parseMcpAuthBody(undefined)).toBeUndefined();
  });

  it("refuses unknown types, missing required fields and bad values", () => {
    expect(parseMcpAuthBody({ type: "provider", provider: {} })).toBeNull();
    expect(parseMcpAuthBody({ type: "nope" })).toBeNull();
    expect(parseMcpAuthBody({ type: "client_credentials", clientId: "a" })).toBeNull();
    expect(parseMcpAuthBody({ type: "private_key_jwt", clientId: "a", privateKey: "k" })).toBeNull();
    expect(parseMcpAuthBody({ type: "authorization_code", redirectPort: 70000 })).toBeNull();
    expect(parseMcpAuthBody({ type: "authorization_code", interactive: "yes" })).toBeNull();
    expect(parseMcpAuthBody("oauth")).toBeNull();
  });

  it("parseConfigBody keeps `auth: false` and a valid object on HTTP, refuses them on stdio and refuses a bad one", () => {
    expect(parseConfigBody({ name: "h", endpoint: "http://h/mcp", auth: false })?.auth).toBe(false);
    expect(parseConfigBody({ name: "h", endpoint: "http://h/mcp", auth: { type: "authorization_code", clientId: "id" } })?.auth).toEqual({ type: "authorization_code", clientId: "id" });
    expect(parseConfigBody({ name: "h", endpoint: "http://h/mcp", auth: {} })?.auth).toBeUndefined();
    expect(parseConfigBody({ name: "s", command: "bunx", auth: false })).toBeNull();
    expect(parseConfigBody({ name: "h", endpoint: "http://h/mcp", auth: { type: "client_credentials" } })).toBeNull();
  });
});

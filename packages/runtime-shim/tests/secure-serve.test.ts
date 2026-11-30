// Run: bun test packages/runtime-shim/tests/secure-serve.test.ts --timeout 15000
//
// F4 — agent servers (A2A, `rax serve`, judge) bound 0.0.0.0 with no auth and
// ran attacker prompts on the operator's credentials. secureServe is the
// fail-closed ingress helper: loopback by default, a non-loopback bind without
// a token is refused, a token (when set) is enforced, and request bodies are
// size-capped before the handler runs.
import { describe, test, expect, afterEach } from "bun:test";
import { secureServe, type AuthenticateResult } from "../src/secure-serve.js";
import type { ServerLike } from "../src/types.js";

let server: ServerLike | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

const ok = () => new Response("ok");

describe("F4 — secureServe", () => {
  test("defaults to loopback (127.0.0.1)", async () => {
    server = await secureServe({ port: 0, fetch: ok });
    expect(server.hostname).toBe("127.0.0.1");
  }, 15000);

  test("refuses a non-loopback bind without a token (fail-closed)", async () => {
    await expect(
      secureServe({ port: 0, hostname: "0.0.0.0", fetch: ok }),
    ).rejects.toThrow(/token/i);
  }, 15000);

  test("allows a non-loopback bind when a token is provided", async () => {
    server = await secureServe({ port: 0, hostname: "0.0.0.0", token: "s3cret", fetch: ok });
    expect(server.hostname).toBe("0.0.0.0");
  }, 15000);

  test("loopback without a token is allowed (local trust)", async () => {
    server = await secureServe({ port: 0, fetch: ok });
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(res.status).toBe(200);
  }, 15000);

  test("rejects a request with no bearer token when a token is configured", async () => {
    server = await secureServe({ port: 0, token: "s3cret", fetch: ok });
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(res.status).toBe(401);
  }, 15000);

  test("rejects a wrong bearer token", async () => {
    server = await secureServe({ port: 0, token: "s3cret", fetch: ok });
    const res = await fetch(`http://127.0.0.1:${server.port}/`, {
      headers: { Authorization: "Bearer wrong" },
    });
    expect(res.status).toBe(401);
  }, 15000);

  test("accepts the correct bearer token", async () => {
    server = await secureServe({ port: 0, token: "s3cret", fetch: ok });
    const res = await fetch(`http://127.0.0.1:${server.port}/`, {
      headers: { Authorization: "Bearer s3cret" },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  }, 15000);

  test("rejects a body over the size cap with 413 before the handler runs", async () => {
    let handlerRan = false;
    server = await secureServe({
      port: 0,
      maxBodyBytes: 16,
      fetch: () => {
        handlerRan = true;
        return new Response("ok");
      },
    });
    const res = await fetch(`http://127.0.0.1:${server.port}/`, {
      method: "POST",
      body: "x".repeat(1000),
    });
    expect(res.status).toBe(413);
    expect(handlerRan).toBe(false);
  }, 15000);
});

// Agent-as-MCP-server plan Task 4: OAuth resource-server mode must satisfy the
// "no non-loopback bind without auth" rule through this boundary, so
// secureServe takes a pluggable, fail-closed authenticator.
describe("secureServe — pluggable authenticator", () => {
  const allow = async (_req: Request): Promise<AuthenticateResult<{ readonly sub: string }>> => ({
    ok: true,
    auth: { sub: "alice" },
  });

  test("token and authenticate together are rejected at startup", async () => {
    await expect(
      // @ts-expect-error token and authenticate are mutually exclusive
      secureServe({ port: 0, token: "s3cret", authenticate: allow, fetch: ok }),
    ).rejects.toThrow(/mutually exclusive/i);
  }, 15000);

  test("a non-loopback bind with authenticate and no token is allowed", async () => {
    server = await secureServe({ port: 0, hostname: "0.0.0.0", authenticate: allow, fetch: ok });
    expect(server.hostname).toBe("0.0.0.0");
  }, 15000);

  test("authenticate ok:false returns its response and never calls fetch", async () => {
    let handlerRan = false;
    server = await secureServe({
      port: 0,
      authenticate: async () => ({
        ok: false,
        response: new Response("denied", { status: 403, headers: { "X-Reason": "scope" } }),
      }),
      fetch: () => {
        handlerRan = true;
        return new Response("ok");
      },
    });
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(res.status).toBe(403);
    expect(res.headers.get("X-Reason")).toBe("scope");
    expect(await res.text()).toBe("denied");
    expect(handlerRan).toBe(false);
  }, 15000);

  test("authenticate throwing fails closed with 401 and does not leak the message", async () => {
    let handlerRan = false;
    server = await secureServe({
      port: 0,
      authenticate: async (): Promise<AuthenticateResult<string>> => {
        throw new Error("jwks unreachable: secret-detail-xyz");
      },
      fetch: () => {
        handlerRan = true;
        return new Response("ok");
      },
    });
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(await res.text()).not.toContain("secret-detail-xyz");
    expect(handlerRan).toBe(false);
  }, 15000);

  test("authenticate success passes the auth value to fetch", async () => {
    let seen: { readonly sub: string } | undefined;
    server = await secureServe({
      port: 0,
      authenticate: allow,
      fetch: (_req, auth) => {
        seen = auth;
        return new Response(`hello ${auth.sub}`);
      },
    });
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello alice");
    expect(seen).toEqual({ sub: "alice" });
  }, 15000);

  test("the body-size cap runs before authenticate (413, authenticate never called)", async () => {
    let authCalled = false;
    server = await secureServe({
      port: 0,
      maxBodyBytes: 16,
      authenticate: async () => {
        authCalled = true;
        return { ok: true, auth: "x" };
      },
      fetch: ok,
    });
    const res = await fetch(`http://127.0.0.1:${server.port}/`, {
      method: "POST",
      body: "x".repeat(1000),
    });
    expect(res.status).toBe(413);
    expect(authCalled).toBe(false);
  }, 15000);
});

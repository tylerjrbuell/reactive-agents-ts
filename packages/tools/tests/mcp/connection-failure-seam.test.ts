// Run: bun test packages/tools/tests/mcp/connection-failure-seam.test.ts --timeout 20000
//
// Seam pin for packages/tools/src/mcp/connection-failure.ts: a failed MCP connect
// carries a typed `status` / `reason`, so hosts (Cortex "Sign in") never parse the
// message or walk the cause chain themselves. End-to-end pins against the OAuth
// fixture live in oauth/stored-login-connect.test.ts (server 401) and
// oauth/authorization-code.test.ts (non-interactive login required).
import { describe, it, expect } from "bun:test";
import { SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";
import { inspect } from "node:util";
import {
  connectionFailureSignal,
  markAuthRequired,
  redactErrorChain,
  toMCPConnectionError,
} from "../../src/mcp/connection-failure.js";

describe("connectionFailureSignal", () => {
  it("an SDK 401 is auth-required with status 401", () => {
    expect(
      connectionFailureSignal(
        new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, "Unauthorized", { status: 401 }),
      ),
    ).toEqual({
      status: 401,
      reason: "auth-required",
    });
  });

  it("a non-auth HTTP status gives status only", () => {
    expect(
      connectionFailureSignal(
        new SdkHttpError(SdkErrorCode.ClientHttpFailedToConnect, "down", { status: 503 }),
      ),
    ).toEqual({ status: 503 });
  });

  it("finds the signal through a wrapping cause", () => {
    const wrapped = new Error("all HTTP transports failed", {
      cause: new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, "Unauthorized", { status: 401 }),
    });
    expect(connectionFailureSignal(wrapped)).toEqual({ status: 401, reason: "auth-required" });
  });

  it("a marked login-required error is auth-required with status 401", () => {
    expect(connectionFailureSignal(markAuthRequired(new Error("Run `rax mcp login x`")))).toEqual({
      status: 401,
      reason: "auth-required",
    });
  });

  it("string error codes, JSON-RPC codes and plain values give nothing", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const rpc = Object.assign(new Error("Method not found"), { code: -32601 });
    expect(connectionFailureSignal(refused)).toEqual({});
    expect(connectionFailureSignal(rpc)).toEqual({});
    expect(connectionFailureSignal("boom")).toEqual({});
    expect(connectionFailureSignal(undefined)).toEqual({});
  });

  it("a cyclic cause chain terminates", () => {
    const a: { cause?: unknown } = {};
    const b = { cause: a };
    a.cause = b;
    expect(connectionFailureSignal(a)).toEqual({});
  });
});

describe("toMCPConnectionError", () => {
  it("keeps message, server, transport and cause, and adds the signal", () => {
    const cause = new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, "Streamable HTTP error: Unauthorized", {
      status: 401,
    });
    const err = toMCPConnectionError(cause, "docs", "streamable-http");
    expect(err._tag).toBe("MCPConnectionError");
    expect(err.message).toBe("Streamable HTTP error: Unauthorized");
    expect(err.serverName).toBe("docs");
    expect(err.transport).toBe("streamable-http");
    expect(err.cause).toBe(cause);
    expect(err.status).toBe(401);
    expect(err.reason).toBe("auth-required");
  });

  it("an unclassified failure has no status or reason", () => {
    const err = toMCPConnectionError(new Error("spawn failed"), "local", "stdio");
    expect(err.status).toBeUndefined();
    expect(err.reason).toBeUndefined();
  });
});

describe("redactErrorChain (F9, 2026-11-30)", () => {
  const SECRET = "refresh-token-echoed-by-the-server-0123456789";
  const redact = (text: string): string => text.split(SECRET).join("[REDACTED]");

  it("redacts message and stack on every link, so the connect error's serialized form carries no secret", () => {
    // Shape of a real failure: the SDK error echoing a raw token-endpoint body
    // sits one or more links below the error the connect path catches.
    const inner = new Error(`HTTP 400: Invalid OAuth error response. Raw body: refresh_token=${SECRET}`);
    const middle = new Error("token refresh failed", { cause: inner });
    const outer = new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, `Unauthorized (${SECRET})`, {
      status: 401,
    });
    Object.defineProperty(outer, "cause", { value: middle, writable: true, configurable: true });

    redactErrorChain(outer, redact);
    const err = toMCPConnectionError(outer, "docs", "streamable-http");

    expect(err.cause).toBe(outer);
    expect(err.status).toBe(401);
    expect(inspect(err, { depth: 20 })).not.toContain(SECRET);
    expect(JSON.stringify(err)).not.toContain(SECRET);
    expect(String(inner.stack)).not.toContain(SECRET);
    expect(inner.message).toContain("[REDACTED]");
  });

  it("redacts a string cause and stops on a cyclic chain", () => {
    const a: { message: string; cause?: unknown } = { message: `a ${SECRET}` };
    const b = { message: "b", cause: a };
    a.cause = b;
    redactErrorChain(a, redact);
    expect(a.message).toBe("a [REDACTED]");

    const withString = { message: "m", cause: `raw ${SECRET}` };
    redactErrorChain(withString, redact);
    expect(withString.cause).toBe("raw [REDACTED]");
  });

  it("leaves a frozen link alone without throwing", () => {
    const frozen = Object.freeze({ message: `f ${SECRET}` });
    expect(() => redactErrorChain(frozen, redact)).not.toThrow();
  });
});

import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthenticateResult } from "@reactive-agents/runtime-shim";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { McpServerConfigError } from "./errors.js";

export type { AuthInfo, OAuthTokenVerifier };

/**
 * OAuth 2.1 resource-server mode for {@link serveAgentMcpHttp} (MCP authorization,
 * revision 2026-07-28). The server only validates access tokens minted by an external
 * authorization server; it never issues tokens or registers clients.
 */
export interface McpOAuthOptions {
  /**
   * Canonical URI of this MCP server, for example `"https://agents.example.com/mcp"`.
   * Tokens MUST carry it as their audience (RFC 8707). `https` is required unless the
   * host is loopback. No fragment.
   */
  readonly resource: string;
  /** Authorization server issuer(s), listed in the metadata. A JWT `iss` must match one exactly. */
  readonly authorizationServers: readonly string[];
  /** JWKS endpoint for the built-in JWT verifier. Exactly one of `jwksUri` and `verifier` is required. */
  readonly jwksUri?: string;
  /** Scopes every call requires. Advertised as `scopes_supported` and in the 401 challenge. */
  readonly requiredScopes?: readonly string[];
  /**
   * Accepted JWS algorithms. Default `["RS256", "ES256", "EdDSA"]`. Symmetric (`HS*`)
   * and `none` are dropped even if listed; an empty result is refused at startup.
   */
  readonly algorithms?: readonly string[];
  /**
   * Custom verifier for opaque tokens (for example RFC 7662 introspection). Its
   * result must carry a `resource` equal to `resource` (fragment ignored) and an
   * `expiresAt` in the future, else the request gets 401; required scopes are still
   * enforced.
   */
  readonly verifier?: OAuthTokenVerifier;
  /**
   * Accept a custom verifier's result that has no `expiresAt`. Default `false`: such a
   * token gets 401, so expiry is always checked. Set only when your verifier already
   * rejects expired tokens. The JWT path always requires `exp`.
   */
  readonly allowTokensWithoutExpiry?: boolean;
  /**
   * Require the RFC 9068 JWT access-token type: header `typ` must be `at+jwt`
   * (`application/at+jwt` also matches), else 401. Stops an ID token or other JWT from
   * the same issuer and audience being used as an access token. Default `false`,
   * because some authorization servers mint access tokens with `typ: "JWT"`.
   * JWT path only: setting it together with `verifier` is refused at startup.
   */
  readonly requireAccessTokenType?: boolean;
}

/** What `authenticate` decided a request may reach: the public metadata, or the MCP endpoint. */
export type OAuthAccess = "metadata" | "authorized";

/** The pieces `serveAgentMcpHttp` wires into `secureServe`. */
export interface OAuthGate {
  /** `secureServe` authenticate hook. Never throws for a bad token; `secureServe` maps any throw to 401. */
  authenticate(req: Request): Promise<AuthenticateResult<OAuthAccess>>;
  /** Serves the RFC 9728 metadata document (GET only). */
  metadata(req: Request): Response;
}

const WELL_KNOWN = "/.well-known/oauth-protected-resource";
const DEFAULT_ALGORITHMS = ["RS256", "ES256", "EdDSA"];
/** Asymmetric JWS algorithms (RFC 7518, RFC 8037, RFC 9864). Anything else is dropped. */
const ASYMMETRIC_ALGORITHMS = new Set([
  "RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA", "Ed25519",
]);
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** RFC 6749 §3.3 scope-token characters; also keeps scopes safe inside a quoted header value. */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
/** `exp`/`nbf` leeway in seconds. */
const CLOCK_TOLERANCE = 60;

/** Parses a URL option, refusing non-loopback `http` (OAuth 2.1 requires TLS). */
function secureUrl(name: string, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new McpServerConfigError(`serveAgentMcpHttp: oauth.${name} is not an absolute URL: ${value}`);
  }
  const loopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname);
  if (url.protocol !== "https:" && !loopbackHttp) {
    throw new McpServerConfigError(`serveAgentMcpHttp: oauth.${name} must use https (http only on loopback): ${value}`);
  }
  return url;
}

const withoutHash = (url: URL): string => url.href.replace(/#.*$/, "");

/** Scopes from RFC 9068 `scope` (space-delimited) or the common `scp` array claim. */
function scopesOf(payload: Record<string, unknown>): readonly string[] {
  if (typeof payload.scope === "string") return payload.scope.split(" ").filter((s) => s.length > 0);
  if (Array.isArray(payload.scp)) return payload.scp.filter((s): s is string => typeof s === "string");
  return [];
}

/** The `Authorization: Bearer` credential, or undefined. The header is the only accepted carrier. */
function bearerOf(req: Request): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") ?? "");
  return match?.[1];
}

/**
 * Builds the resource-server gate. Validates configuration up front and throws
 * {@link McpServerConfigError} on anything unsafe or ambiguous.
 *
 * Every failure path fails closed: a missing, malformed, foreign, expired or
 * unverifiable token gets 401 with the RFC 9728 challenge; a missing scope gets 403
 * `insufficient_scope`. Responses never echo the token or a verifier's error text.
 * The verified token and its claims stay here: nothing is passed to the executor.
 */
export function createOAuthGate(options: McpOAuthOptions): OAuthGate {
  const resourceUrl = secureUrl("resource", options.resource);
  if (resourceUrl.hash !== "") {
    throw new McpServerConfigError("serveAgentMcpHttp: oauth.resource must not contain a fragment (RFC 8707)");
  }
  if (options.authorizationServers.length === 0) {
    throw new McpServerConfigError("serveAgentMcpHttp: oauth.authorizationServers needs at least one issuer");
  }
  for (const issuer of options.authorizationServers) secureUrl("authorizationServers", issuer);
  const requiredScopes = options.requiredScopes ?? [];
  for (const scope of requiredScopes) {
    if (!SCOPE_TOKEN.test(scope)) throw new McpServerConfigError(`serveAgentMcpHttp: invalid scope token: ${scope}`);
  }
  if ((options.jwksUri === undefined) === (options.verifier === undefined)) {
    throw new McpServerConfigError("serveAgentMcpHttp: oauth needs exactly one of `jwksUri` and `verifier`");
  }
  const algorithms = (options.algorithms ?? DEFAULT_ALGORITHMS).filter((alg) => ASYMMETRIC_ALGORITHMS.has(alg));
  if (algorithms.length === 0) {
    throw new McpServerConfigError("serveAgentMcpHttp: oauth.algorithms has no asymmetric algorithm (HS* and none are refused)");
  }
  if (options.requireAccessTokenType === true && options.verifier !== undefined) {
    throw new McpServerConfigError(
      "serveAgentMcpHttp: oauth.requireAccessTokenType checks the JWT header and only applies with `jwksUri`",
    );
  }
  const jwks = options.jwksUri === undefined ? undefined : createRemoteJWKSet(secureUrl("jwksUri", options.jwksUri));
  const verifier = options.verifier;

  // RFC 9728 §3.1: the well-known segment goes between the host and the resource path.
  const resourcePath = resourceUrl.pathname === "/" ? "" : resourceUrl.pathname;
  const metadataUrl = `${resourceUrl.origin}${WELL_KNOWN}${resourcePath}`;
  const metadataPaths = new Set([WELL_KNOWN, `${WELL_KNOWN}${resourcePath}`]);
  const metadataBody = JSON.stringify({
    resource: options.resource,
    authorization_servers: options.authorizationServers,
    ...(requiredScopes.length > 0 ? { scopes_supported: requiredScopes } : {}),
    bearer_methods_supported: ["header"],
  });
  // MCP 2026-07-28: servers SHOULD NOT put offline_access in the challenge scope.
  const challengeScope = requiredScopes.filter((s) => s !== "offline_access").join(" ");
  const scopeParam = challengeScope === "" ? "" : `, scope="${challengeScope}"`;

  const refuse = (status: number, challenge: string, message: string): AuthenticateResult<OAuthAccess> => ({
    ok: false,
    response: new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }), {
      status,
      headers: { "Content-Type": "application/json", "WWW-Authenticate": challenge },
    }),
  });
  const unauthorized = (error?: string): AuthenticateResult<OAuthAccess> =>
    refuse(
      401,
      `Bearer ${error === undefined ? "" : `error="${error}", `}resource_metadata="${metadataUrl}"${scopeParam}`,
      "Unauthorized",
    );

  /** Granted scopes of a valid token for this resource, or undefined when invalid. Throws fail closed. */
  const verify = async (token: string): Promise<readonly string[] | undefined> => {
    if (jwks !== undefined) {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: [...options.authorizationServers],
        audience: options.resource,
        algorithms,
        clockTolerance: CLOCK_TOLERANCE,
        requiredClaims: ["exp"],
        // jose compares case-insensitively and ignores an `application/` prefix.
        ...(options.requireAccessTokenType === true ? { typ: "at+jwt" } : {}),
      });
      return scopesOf(payload);
    }
    if (verifier === undefined) return undefined;
    const info = await verifier.verifyAccessToken(token);
    if (info.resource === undefined || withoutHash(info.resource) !== withoutHash(resourceUrl)) return undefined;
    // Expired tokens MUST get 401; a result without expiresAt cannot show it is not expired.
    if (info.expiresAt === undefined) return options.allowTokensWithoutExpiry === true ? info.scopes : undefined;
    if (info.expiresAt + CLOCK_TOLERANCE < Date.now() / 1000) return undefined;
    return info.scopes;
  };

  return {
    authenticate: async (req) => {
      const url = new URL(req.url);
      if (metadataPaths.has(url.pathname)) return { ok: true, auth: "metadata" };
      // MCP: access tokens MUST NOT be sent in the query string; refuse rather than ignore.
      if (url.searchParams.has("access_token")) {
        return refuse(400, `Bearer error="invalid_request", resource_metadata="${metadataUrl}"`, "Bad Request");
      }
      const token = bearerOf(req);
      if (token === undefined) return unauthorized();
      let granted: readonly string[] | undefined;
      try {
        granted = await verify(token);
      } catch {
        granted = undefined; // signature, claim, JWKS fetch or verifier failure: fail closed
      }
      if (granted === undefined) return unauthorized("invalid_token");
      if (!requiredScopes.every((s) => granted.includes(s))) {
        return refuse(
          403,
          `Bearer error="insufficient_scope", scope="${challengeScope}", resource_metadata="${metadataUrl}"`,
          "Forbidden: insufficient scope",
        );
      }
      return { ok: true, auth: "authorized" };
    },
    metadata: (req) =>
      req.method === "GET"
        ? new Response(metadataBody, { headers: { "Content-Type": "application/json" } })
        : new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } }),
  };
}

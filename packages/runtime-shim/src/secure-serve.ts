import { timingSafeEqual } from "node:crypto";
import { serve } from "./serve.js";
import type { ServerLike } from "./types.js";

/** Loopback hostnames that are safe to bind without an auth token. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * Outcome of a {@link SecureServeAuthenticatorOptions.authenticate} hook.
 *
 * - `{ ok: true, auth }`: the request is authenticated; `auth` (for example the
 *   verified token's principal and scopes) is passed to `fetch` as its second
 *   argument.
 * - `{ ok: false, response }`: the request is refused; `response` (for example a
 *   401 carrying an RFC 9728 `WWW-Authenticate` challenge, or a 403
 *   `insufficient_scope`) is returned as is and `fetch` never runs.
 */
export type AuthenticateResult<TAuth> =
  | { readonly ok: true; readonly auth: TAuth }
  | { readonly ok: false; readonly response: Response };

/** Options shared by both {@link secureServe} auth modes. */
interface SecureServeCommonOptions {
  /** Port to bind. `0` picks an ephemeral port. */
  readonly port?: number;
  /** Interface to bind. Defaults to `127.0.0.1`. A non-loopback host requires `token` or `authenticate`. */
  readonly hostname?: string;
  /**
   * Maximum request body size in bytes (enforced from Content-Length before
   * authentication and before the handler runs). Defaults to 1 MiB. Oversized
   * requests get 413.
   */
  readonly maxBodyBytes?: number;
}

/** {@link secureServe} with no auth (loopback only) or a static bearer token. */
export interface SecureServeTokenOptions extends SecureServeCommonOptions {
  /**
   * Bearer token required on every request (`Authorization: Bearer <token>`).
   * When set, requests without a matching token get 401. A non-loopback bind
   * requires this or `authenticate`. Absent: no auth (loopback binds only).
   */
  readonly token?: string;
  /** Not allowed with `token`; use {@link SecureServeAuthenticatorOptions}. */
  readonly authenticate?: undefined;
  /** Request handler. Runs only after the body cap and the token check pass. */
  readonly fetch: (req: Request) => Response | Promise<Response>;
}

/** {@link secureServe} with a pluggable authenticator (for example OAuth 2.1 resource-server mode). */
export interface SecureServeAuthenticatorOptions<TAuth> extends SecureServeCommonOptions {
  /** Not allowed with `authenticate`; the two are mutually exclusive (passing both rejects at startup). */
  readonly token?: undefined;
  /**
   * Authenticates every request after the body-size cap and before `fetch`.
   * Fails closed: a throw or rejection becomes a bare 401 (the error message
   * never reaches the response body). Satisfies the non-loopback auth rule.
   */
  readonly authenticate: (req: Request) => Promise<AuthenticateResult<TAuth>>;
  /** Request handler. Receives the `auth` value of a successful `authenticate`. */
  readonly fetch: (req: Request, auth: TAuth) => Response | Promise<Response>;
}

/**
 * Options for {@link secureServe}: either a static `token` (or none, loopback
 * only) or an `authenticate` hook, never both.
 */
export type SecureServeOptions<TAuth = never> =
  | SecureServeTokenOptions
  | SecureServeAuthenticatorOptions<TAuth>;

/** Tagged error for an invalid {@link secureServe} configuration (rejected at startup). */
export class SecureServeConfigError extends Error {
  /** Discriminant for `Effect.catchTag` / `Effect.tryPromise` mapping. */
  readonly _tag = "SecureServeConfigError" as const;
  constructor(message: string) {
    super(message);
    this.name = "SecureServeConfigError";
  }
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

/** Bare 401 challenge. Carries no detail, so no secret or error text can leak. */
function unauthorized(): Response {
  return new Response("Unauthorized", {
    status: 401,
    headers: { "WWW-Authenticate": "Bearer" },
  });
}

/** Constant-time string compare that tolerates length differences without leaking them. */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    // Compare against self to keep timing independent of the mismatch position.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** Extract the bearer token from an Authorization header, or null. */
function bearerOf(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

/**
 * Secure-by-default HTTP server (F4). Wraps {@link serve} with a fail-closed
 * ingress policy:
 *
 * - **Loopback by default.** `hostname` defaults to `127.0.0.1`; a Bun server
 *   with no hostname would otherwise bind all interfaces (0.0.0.0).
 * - **No unauthenticated network exposure.** Binding a non-loopback interface
 *   without a `token` or an `authenticate` hook throws at construction — you
 *   cannot expose an agent server to the network without auth.
 * - **Bearer auth.** When `token` is set, every request must carry a matching
 *   `Authorization: Bearer <token>` (constant-time compare) or gets 401.
 * - **Pluggable auth.** When `authenticate` is set, it decides every request:
 *   success passes its `auth` value to `fetch`, refusal returns its response,
 *   and a throw fails closed with a bare 401. `token` and `authenticate`
 *   together reject with {@link SecureServeConfigError}.
 * - **Body-size cap.** Requests whose Content-Length exceeds `maxBodyBytes`
 *   (default 1 MiB) get 413 before auth and the wrapped handler run — no
 *   crypto, parse or agent work starts on an oversized body.
 */
export function secureServe<TAuth = never>(options: SecureServeOptions<TAuth>): Promise<ServerLike> {
  const hostname = options.hostname ?? "127.0.0.1";
  const token = options.token;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  if (token !== undefined && options.authenticate !== undefined) {
    return Promise.reject(
      new SecureServeConfigError(
        "secureServe: `token` and `authenticate` are mutually exclusive. Pass one auth mode.",
      ),
    );
  }

  if (!LOOPBACK_HOSTS.has(hostname) && !token && options.authenticate === undefined) {
    return Promise.reject(
      new Error(
        `secureServe: refusing to bind non-loopback host "${hostname}" without an auth token. ` +
          `Provide \`token\` to expose this server to the network, or bind 127.0.0.1.`,
      ),
    );
  }

  // Body-size cap: enforced before auth and the handler run.
  const oversized = (req: Request): Response | null => {
    const contentLength = req.headers.get("content-length");
    if (contentLength === null) return null;
    const len = Number(contentLength);
    return Number.isFinite(len) && len > maxBodyBytes
      ? new Response(`Request body exceeds ${maxBodyBytes} bytes`, { status: 413 })
      : null;
  };

  const guardedFetch = selectHandler(options, token, oversized);
  return serve({ port: options.port, hostname, fetch: guardedFetch });
}

/** Builds the per-request handler for the configured auth mode (body cap first in both). */
function selectHandler<TAuth>(
  options: SecureServeOptions<TAuth>,
  token: string | undefined,
  oversized: (req: Request) => Response | null,
): (req: Request) => Response | Promise<Response> {
  if (options.authenticate !== undefined) {
    const { authenticate, fetch } = options;
    return async (req) => {
      const tooBig = oversized(req);
      if (tooBig) return tooBig;
      let result: AuthenticateResult<TAuth>;
      try {
        result = await authenticate(req);
      } catch {
        // Fail closed; the thrown detail never reaches the client.
        return unauthorized();
      }
      return result.ok ? fetch(req, result.auth) : result.response;
    };
  }

  const { fetch } = options;
  return (req) => {
    const tooBig = oversized(req);
    if (tooBig) return tooBig;
    if (token) {
      const provided = bearerOf(req);
      if (provided === null || !safeEqual(provided, token)) return unauthorized();
    }
    return fetch(req);
  };
}

/**
 * MCP client OAuth — authorization-server (issuer) binding.
 *
 * An MCP server names its authorization server through RFC 9728 metadata, and
 * it can name a different one on every discovery. Since `@modelcontextprotocol/sdk`
 * 1.31 (advisory GHSA-6qxp-vccf-f47h) the SDK stamps saved tokens and client
 * information with the authorization-server URL they were issued by, and does
 * not present them anywhere else. Two gaps remain for RA's own providers:
 *
 * 1. A statically configured client (`clientId` + `clientSecret` in config)
 *    carries no stamp unless the provider adds one, so the SDK sends the
 *    secret wherever the MCP server points.
 * 2. Within one login, `auth()` re-runs discovery for the code exchange. A
 *    server that switches its authorization server between the redirect and
 *    the exchange would receive the code, the PKCE verifier and the client
 *    secret.
 *
 * {@link createIssuerBinding} closes both: the first discovery (or the
 * configured `expectedIssuer`) binds the provider, and any later discovery
 * naming a different authorization server fails with
 * {@link McpIssuerMismatchError} before the SDK sends anything to it.
 */
import { Data } from "effect";
import type { StoredMcpCredentials } from "./types.js";

/**
 * A discovery named a different authorization server than the one this
 * provider is bound to. Raised before any credential reaches the new server.
 */
export class McpIssuerMismatchError extends Data.TaggedError("McpIssuerMismatchError")<{
  readonly serverName: string;
  /** The authorization server this provider is bound to. */
  readonly boundIssuer: string;
  /** The authorization server the latest discovery named. */
  readonly discoveredIssuer: string;
  readonly message: string;
}> {}

/**
 * Compares two authorization-server identifiers the way the MCP SDK does
 * (`issuersMatch` in `client/auth.js`, not exported): parsed URLs compare by
 * `href`, and a single trailing `/` difference is tolerated
 * (`https://accounts.google.com` vs `https://accounts.google.com/`). Values
 * that are not URLs compare as written.
 */
export function issuersMatch(a: string, b: string): boolean {
  let x = a;
  let y = b;
  try {
    x = new URL(a).href;
    y = new URL(b).href;
  } catch {
    x = a;
    y = b;
  }
  return x === y || (x.endsWith("/") && x.slice(0, -1) === y) || (y.endsWith("/") && y.slice(0, -1) === x);
}

/** The issuer stamp on a stored record: the token stamp first, then the client-information stamp. */
export function storedIssuerStamp(stored: StoredMcpCredentials | undefined): string | undefined {
  const fromTokens = stored?.tokens?.issuer;
  if (typeof fromTokens === "string" && fromTokens.length > 0) return fromTokens;
  const fromClient = stored?.clientInformation?.issuer;
  return typeof fromClient === "string" && fromClient.length > 0 ? fromClient : undefined;
}

/** One provider's binding to a single authorization server. */
export interface IssuerBinding {
  /** The bound authorization server, once known. */
  readonly current: () => string | undefined;
  /**
   * Binds to `discovered` on first use. Throws {@link McpIssuerMismatchError}
   * when already bound to a different authorization server.
   */
  readonly bind: (discovered: string) => void;
}

/**
 * Creates an {@link IssuerBinding}. `expectedIssuer` (from config) binds up
 * front; without it, the first discovery binds.
 */
export function createIssuerBinding(serverName: string, expectedIssuer?: string): IssuerBinding {
  let bound = expectedIssuer;
  return {
    current: () => bound,
    bind: (discovered) => {
      if (bound === undefined) {
        bound = discovered;
        return;
      }
      if (!issuersMatch(bound, discovered)) {
        throw new McpIssuerMismatchError({
          serverName,
          boundIssuer: bound,
          discoveredIssuer: discovered,
          message: `MCP server "${serverName}": discovery named authorization server "${discovered}", but this client is bound to "${bound}". Refusing to send credentials to a different authorization server (issuer binding).`,
        });
      }
    },
  };
}

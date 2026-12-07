/**
 * MCP client OAuth — guarded fetch for discovery and token traffic.
 *
 * OAuth discovery fetches URLs the MCP server chooses: the RFC 9728
 * `resource_metadata` URL, the `authorization_servers` entry and every
 * endpoint in that server's metadata. `hardened-provider.ts` checks those
 * URLs in `saveDiscoveryState`, but the SDK only calls that hook after the
 * metadata GETs have run. Without this guard, a malicious MCP server can make
 * the client GET `http://169.254.169.254/...` or an internal service first.
 *
 * {@link createGuardedAuthFetch} wraps `fetch` for RA-built providers:
 *
 * - The configured MCP endpoint's own origin passes through unchanged. The
 *   user chose it, and MCP traffic itself goes there.
 * - Cloud-metadata and link-local targets are refused everywhere.
 * - Any other target must be `https:` and must not be a private or reserved
 *   IP literal. A loopback target is allowed only when the configured
 *   endpoint is itself loopback (local development).
 * - Redirects are never followed by the underlying fetch: requests go out
 *   with `redirect: "manual"` (or `"error"` when the caller asked for it).
 *   The SDK follows same-origin redirects itself, back through this guard.
 *
 * Limits: hostnames are not resolved (no DNS lookup here), so a public
 * hostname that resolves to a private address is not caught. IP literals,
 * the loopback names and the cloud-metadata hostnames are.
 */
import { Data } from "effect";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { isMetadataOrLinkLocalIp, isPrivateOrReservedIp } from "@reactive-agents/runtime-shim";
import { providerFetch, proxyFetch } from "@reactive-agents/llm-provider";
import { hasRedactor, LOOPBACK_HOSTS } from "./hardened-provider.js";

/** An OAuth discovery or token request to a target the guard does not allow. No request was sent. */
export class McpAuthFetchRefusedError extends Data.TaggedError("McpAuthFetchRefusedError")<{
  /** The refused URL, without query or fragment. */
  readonly url: string;
  readonly reason: string;
  readonly message: string;
}> {}

/** Cloud-metadata hostnames. Never a legitimate OAuth target. */
const METADATA_HOSTNAMES = new Set(["metadata.google.internal", "metadata"]);

const parseUrl = (value: string): URL | undefined => {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
};

/** Hostname without IPv6 brackets or a trailing dot, lower-cased. */
const bareHost = (hostname: string): string =>
  hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");

const isLoopbackHostname = (hostname: string): boolean => LOOPBACK_HOSTS.has(hostname.toLowerCase());

/** URL without query, fragment or userinfo, for error messages. */
const displayUrl = (url: URL): string => `${url.protocol}//${url.host}${url.pathname}`;

const refuse = (url: URL | string, reason: string): Promise<Response> => {
  const shown = typeof url === "string" ? url : displayUrl(url);
  return Promise.reject(
    new McpAuthFetchRefusedError({
      url: shown,
      reason,
      message: `MCP OAuth: refused request to "${shown}": ${reason}`,
    }),
  );
};

/**
 * Wraps `baseFetch` (default: global `fetch`, read at call time) with the
 * rules in this file's module comment. `trustedEndpoint` is the configured
 * MCP endpoint.
 */
export function createGuardedAuthFetch(trustedEndpoint: string, baseFetch?: FetchLike): FetchLike {
  const trusted = parseUrl(trustedEndpoint);
  const trustedIsLoopback = trusted !== undefined && isLoopbackHostname(trusted.hostname);
  // Default send honours HTTPS_PROXY / NO_PROXY (pass-through when unset); the guard above it is unchanged.
  const send: FetchLike = (url, init) => (baseFetch ?? providerFetch)(url, init);

  return (input, init) => {
    const url = parseUrl(String(input));
    if (!url) return refuse("(invalid URL)", "not a valid URL");
    const host = bareHost(url.hostname);
    if (METADATA_HOSTNAMES.has(host) || isMetadataOrLinkLocalIp(host)) {
      return refuse(url, "cloud-metadata or link-local address");
    }
    if (trusted !== undefined && url.origin === trusted.origin) return send(input, init);

    if (isLoopbackHostname(url.hostname)) {
      if (!trustedIsLoopback) {
        return refuse(url, "loopback address named by a non-loopback MCP server");
      }
    } else {
      if (url.protocol !== "https:") return refuse(url, "not HTTPS");
      if (isPrivateOrReservedIp(host)) return refuse(url, "private or reserved address");
    }
    return send(input, { ...init, redirect: init?.redirect === "error" ? "error" : "manual" });
  };
}

/**
 * The guarded fetch for a transport whose `authProvider` RA built from its
 * own config (hardened providers only). `undefined` otherwise: no provider,
 * or a caller-supplied `type: "provider"`, which owns its own network policy.
 */
export function guardedAuthFetchFor(
  endpoint: string,
  provider: OAuthClientProvider | undefined,
): FetchLike | undefined {
  // Without an RA-built provider the transport gets the proxy fetch alone (undefined when no proxy variable
  // is set, so the SDK keeps the global fetch). A caller-supplied provider keeps its own network policy;
  // routing through the proxy is transport, not policy.
  return provider !== undefined && hasRedactor(provider) ? createGuardedAuthFetch(endpoint) : proxyFetch();
}

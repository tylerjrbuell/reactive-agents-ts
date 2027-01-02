/**
 * MCP client OAuth — machine-to-machine provider construction.
 *
 * Part of Task 3 of `wiki/Planning/Implementation-Plans/2026-09-17-mcp-client-oauth.md`.
 *
 * Turns a `server.auth` config (Task 2's {@link MCPAuthConfig}) into a real
 * `@modelcontextprotocol/client` `OAuthClientProvider`, wired into an
 * {@link MCPTokenStore} so tokens survive across `connect()` calls (the SDK's
 * own `ClientCredentialsProvider`/`PrivateKeyJwtProvider` keep tokens in
 * memory only — see their `tokens()`/`saveTokens()` in
 * `@modelcontextprotocol/client`, both synchronous,
 * both backed by a private instance field that dies with the provider
 * instance).
 *
 * `authorization_code` is Task 4's `createAuthorizationCodeProvider` — the
 * interactive, loopback-listener-backed grant (see
 * `./authorization-code-provider.ts`). The `default` branch below is the
 * actual exhaustiveness guard: every currently known `MCPAuthConfig["type"]`
 * has its own `case`, so `config` narrows to `never` in `default`. If a
 * future `MCPAuthConfig` variant is added without a corresponding `case`,
 * `default`'s `config` stops narrowing to `never` and the
 * `satisfies never` assignment fails to compile — a real type-checked
 * exhaustiveness check, not a runtime string comparison.
 */
import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type { MCPServer } from "../../types.js";
import { loadMcpClient } from "../load-mcp-client.js";
import { createAuthorizationCodeProvider } from "./authorization-code-provider.js";
import { hardenProvider } from "./hardened-provider.js";
import { canonicalResourceKey } from "./token-store.js";
import type { MCPTokenStore } from "./types.js";

/**
 * Wraps a lazily constructed in-memory-only `OAuthClientProvider` (the SDK's
 * M2M providers) so `@modelcontextprotocol/client` is only loaded on the first
 * async auth call while `tokens()`/`saveTokens()` round-trip through `store`.
 *
 * `tokens()` checks the store FIRST — this is what makes a second `connect()`
 * against the same resource reuse a persisted token without a network round
 * trip: `StreamableHTTPClientTransport._commonHeaders()` calls
 * `authProvider.tokens()` before every request and attaches it as a Bearer
 * header directly, without ever calling the SDK's `auth()` orchestrator (and
 * therefore without a token-endpoint POST) when `tokens()` already returns a
 * token.
 *
 * Synchronous metadata (`redirectUrl`, `clientMetadata`, and whether
 * `addClientAuthentication` is present) is exposed up front so callers and
 * `hardenProvider` observe the exact same provider shape without eagerly
 * loading the SDK.
 */
function withLazyPersistence(
  loadInner: () => Promise<OAuthClientProvider>,
  metadata: OAuthClientMetadata,
  hasAddClientAuthentication: boolean,
  store: MCPTokenStore,
  resourceUrl: string,
): OAuthClientProvider {
  const key = canonicalResourceKey(resourceUrl);
  let innerPromise: Promise<OAuthClientProvider> | undefined;
  const getInner = (): Promise<OAuthClientProvider> => {
    innerPromise ??= loadInner();
    return innerPromise;
  };

  return {
    get redirectUrl() {
      return undefined;
    },
    get clientMetadata() {
      return metadata;
    },
    clientMetadataUrl: undefined,
    state: undefined,

    clientInformation: async (ctx?: OAuthClientInformationContext) =>
      (await getInner()).clientInformation(ctx),
    saveClientInformation: undefined,

    tokens: async (ctx?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined> => {
      const stored = await store.get(key);
      if (stored?.tokens) return stored.tokens;
      return await (await getInner()).tokens(ctx);
    },
    saveTokens: async (tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext): Promise<void> => {
      await (await getInner()).saveTokens(tokens, ctx);
      const existing = await store.get(key);
      await store.set(key, {
        tokens,
        clientInformation: existing?.clientInformation,
        discoveryState: existing?.discoveryState,
        login: existing?.login,
        resourceUrl,
        savedAt: Date.now(),
      });
    },

    redirectToAuthorization: async (url) => {
      await (await getInner()).redirectToAuthorization(url);
    },
    saveCodeVerifier: async (verifier) => {
      await (await getInner()).saveCodeVerifier(verifier);
    },
    codeVerifier: async () => (await getInner()).codeVerifier(),

    addClientAuthentication: hasAddClientAuthentication
      ? async (headers, params, url, serverMetadata) => {
          const inner = await getInner();
          await inner.addClientAuthentication?.(headers, params, url, serverMetadata);
        }
      : undefined,
    prepareTokenRequest: async (scope) => (await getInner()).prepareTokenRequest?.(scope),
    validateResourceURL: undefined,

    invalidateCredentials: async (scope) => {
      await (await getInner()).invalidateCredentials?.(scope);
      if (scope === "all" || scope === "tokens") {
        await store.delete(key);
      }
    },

    // Deliberately NOT implemented: the SDK's `OAuthClientProvider.discoveryState`/
    // `saveDiscoveryState` use the SDK's own `OAuthDiscoveryState` shape (RFC 9728
    // "authorizationServerUrl" + friends), which is a different, incompatible type
    // from this package's `OAuthDiscoveryState` (Task 2, `./types.ts` — a smaller,
    // MCPTokenStore-facing shape). `inner` (the SDK's own M2M provider classes)
    // doesn't implement these either — they're optional, and the M2M grant this
    // task covers doesn't need cross-connect discovery-state caching for its tests
    // to pass. Bridging the two shapes is left for whichever task next needs
    // discovery-state persistence.
  };
}

/** Server endpoint, required for any grant type that needs a store key or a resource URL. */
function requireEndpoint(server: MCPServer): string {
  if (!server.endpoint) {
    throw new Error(
      `MCP server "${server.name}": OAuth auth requires an "endpoint" (transport "${server.transport}" has none)`,
    );
  }
  return server.endpoint;
}

/**
 * Builds an `OAuthClientProvider` for `server`, or `undefined` when
 * `server.auth` is unset (today's static-header-token behavior — a caller
 * passing `headers: { Authorization: "Bearer ..." }` without `auth` — is
 * completely unaffected by this function; see `mcp-client.ts`'s
 * `createTransport`, which only reaches for this when `server.auth` exists).
 */
export function createAuthProvider(
  server: MCPServer,
  store: MCPTokenStore,
): OAuthClientProvider | undefined {
  const config = server.auth;
  if (!config) return undefined;

  switch (config.type) {
    case "provider":
      // Escape hatch: RA does not wrap a caller-supplied provider. The
      // caller owns its own security properties (token persistence,
      // refresh, etc.) — wrapping it here would be an unrequested and
      // possibly unwanted behavior change.
      return config.provider;

    case "client_credentials": {
      const resourceUrl = requireEndpoint(server);
      const metadata: OAuthClientMetadata = {
        client_name: "client-credentials-client",
        redirect_uris: [],
        grant_types: ["client_credentials"],
        token_endpoint_auth_method: "client_secret_basic",
        scope: config.scope,
      };
      const loadInner = async (): Promise<OAuthClientProvider> => {
        const { ClientCredentialsProvider } = await loadMcpClient();
        return new ClientCredentialsProvider({
          clientId: config.clientId,
          clientSecret: config.clientSecret,
          scope: config.scope,
          expectedIssuer: config.expectedIssuer,
        });
      };
      // Hardened per Task 5 — closes Task 0's issuer-mix-up / HTTPS-downgrade
      // gaps and provides the error-message redactor `mcp-client.ts` uses.
      // Not applied to `type: "provider"` (see that case's own comment).
      return hardenProvider(withLazyPersistence(loadInner, metadata, false, store, resourceUrl), {
        serverName: server.name,
        expectedIssuer: config.expectedIssuer,
      });
    }

    case "private_key_jwt": {
      const resourceUrl = requireEndpoint(server);
      const metadata: OAuthClientMetadata = {
        client_name: "private-key-jwt-client",
        redirect_uris: [],
        grant_types: ["client_credentials"],
        token_endpoint_auth_method: "private_key_jwt",
        scope: config.scope,
      };
      const loadInner = async (): Promise<OAuthClientProvider> => {
        const { PrivateKeyJwtProvider } = await loadMcpClient();
        return new PrivateKeyJwtProvider({
          clientId: config.clientId,
          privateKey: config.privateKey,
          algorithm: config.algorithm,
          scope: config.scope,
          expectedIssuer: config.expectedIssuer,
        });
      };
      return hardenProvider(withLazyPersistence(loadInner, metadata, true, store, resourceUrl), {
        serverName: server.name,
        expectedIssuer: config.expectedIssuer,
      });
    }

    case "authorization_code":
      return hardenProvider(createAuthorizationCodeProvider(server, config, store), {
        serverName: server.name,
        expectedIssuer: config.expectedIssuer,
      });

    default: {
      // Exhaustiveness guard: every known `MCPAuthConfig["type"]` has a
      // `case` above, so `config` is `never` here. Adding a new variant to
      // `MCPAuthConfig` without a corresponding `case` breaks this
      // assignment at compile time.
      const _exhaustive = config satisfies never;
      throw new Error(
        `MCP server "${server.name}": unsupported auth type "${String((_exhaustive as { type?: unknown })?.type)}"`,
      );
    }
  }
}

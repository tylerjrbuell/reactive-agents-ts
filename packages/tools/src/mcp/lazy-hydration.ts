import { Deferred, Effect, Ref } from "effect";

import type { MCPServer } from "../types.js";
import type { MCPConnectionError } from "../errors.js";

/**
 * Connection config for a lazily registered MCP server. Same shape
 * `ToolService.connectMCPServer` accepts; `transport` is inferred from
 * `command` / `endpoint` when omitted.
 */
export type MCPServerConnectConfig = Omit<
  Pick<
    MCPServer,
    | "name"
    | "transport"
    | "endpoint"
    | "command"
    | "args"
    | "cwd"
    | "env"
    | "headers"
    | "auth"
    | "tokenStore"
    | "defaultRiskLevel"
    | "readOnly"
    | "trustAnnotations"
    | "trustMode"
    | "userInstalled"
  >,
  "transport"
> & {
  /** Optional: inferred from `command` (stdio) or `endpoint` (sse / streamable-http). */
  readonly transport?: MCPServer["transport"];
};

/**
 * Split an MCP tool name `<server>/<tool>` at its first `/`.
 *
 * @returns the server and tool parts, or `undefined` for a name with no
 *   server prefix (a plain built-in or custom tool name).
 */
export function splitMCPToolName(
  toolName: string,
): { readonly server: string; readonly tool: string } | undefined {
  const idx = toolName.indexOf("/");
  if (idx <= 0 || idx === toolName.length - 1) return undefined;
  return { server: toolName.slice(0, idx), tool: toolName.slice(idx + 1) };
}

/** Registry of lazy MCP servers plus a per-server shared in-flight hydration. */
export interface LazyMCPHydrator {
  /** Register (or replace) a lazy server. The registration is the allowlist. */
  readonly register: (config: MCPServerConnectConfig) => Effect.Effect<void, never>;
  /** The registered config for `serverName`, if any. */
  readonly get: (
    serverName: string,
  ) => Effect.Effect<MCPServerConnectConfig | undefined, never>;
  /** Names of all registered lazy MCP servers. */
  readonly listNames: () => Effect.Effect<readonly string[], never>;
  /**
   * Run `connect` for `serverName` once however many callers race: the first
   * caller connects, concurrent callers await the same result. A failure is
   * shared with the callers already waiting, then forgotten, so the next call
   * retries.
   */
  readonly hydrate: (
    serverName: string,
    connect: Effect.Effect<MCPServer, MCPConnectionError>,
  ) => Effect.Effect<MCPServer, MCPConnectionError>;
}

/** Build a {@link LazyMCPHydrator}. */
export const makeLazyMCPHydrator: Effect.Effect<LazyMCPHydrator> = Effect.gen(
  function* () {
    const servers = yield* Ref.make(new Map<string, MCPServerConnectConfig>());
    const inflight = yield* Ref.make(
      new Map<string, Deferred.Deferred<MCPServer, MCPConnectionError>>(),
    );

    const register = (config: MCPServerConnectConfig): Effect.Effect<void, never> =>
      Ref.update(servers, (m) => new Map(m).set(config.name, config));

    const get = (
      serverName: string,
    ): Effect.Effect<MCPServerConnectConfig | undefined, never> =>
      Ref.get(servers).pipe(Effect.map((m) => m.get(serverName)));

    const listNames = (): Effect.Effect<readonly string[], never> =>
      Ref.get(servers).pipe(Effect.map((m) => [...m.keys()]));

    const hydrate = (
      serverName: string,
      connect: Effect.Effect<MCPServer, MCPConnectionError>,
    ): Effect.Effect<MCPServer, MCPConnectionError> =>
      Effect.gen(function* () {
        const fresh = yield* Deferred.make<MCPServer, MCPConnectionError>();
        type Slot = Deferred.Deferred<MCPServer, MCPConnectionError>;
        const claim = yield* Ref.modify(
          inflight,
          (m): readonly [{ readonly shared: Slot; readonly leader: boolean }, Map<string, Slot>] => {
            const existing = m.get(serverName);
            if (existing !== undefined) return [{ shared: existing, leader: false }, m];
            return [{ shared: fresh, leader: true }, new Map(m).set(serverName, fresh)];
          },
        );
        const { shared, leader } = claim;
        if (!leader) return yield* Deferred.await(shared);
        return yield* connect.pipe(
          Effect.onExit((exit) =>
            Ref.update(inflight, (m) => {
              const next = new Map(m);
              next.delete(serverName);
              return next;
            }).pipe(Effect.zipRight(Deferred.done(shared, exit))),
          ),
        );
      });

    return { register, get, listNames, hydrate };
  },
);

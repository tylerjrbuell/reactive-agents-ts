import { Layer, Effect, Option } from "effect";
import type { EventBus } from "@reactive-agents/core";
import { META_TOOLS } from "@reactive-agents/reasoning";
import {
  createToolsLayer,
  matchesAllowedTool,
  MCPConnectionError,
  resolveToolName,
  ToolNotFoundError,
  ToolResultCache,
  ToolService,
  type ToolInput,
} from "@reactive-agents/tools";
import { withAttachedMcpTools } from "./engine/phases/agent-loop/setup/mcp-allowlist.js";
import { withRiskLevelOverrides, type ToolRiskLevelOverrides } from "./tool-risk-levels.js";

// Extracted verbatim from runtime.ts (GH #267).
/**
 * Build the optional ToolService layer for a runtime factory.
 *
 * Encapsulates the gate (`enableTools || mcpServers.length > 0`) and the
 * optional `allowedTools` filtering wrap that both `createRuntime` and
 * `createLightRuntime` previously open-coded as ~70-LOC duplicate blocks.
 *
 * Returns a typed `Layer.Layer<ToolService>` (or `null` when tools are
 * disabled) — no `as ComposableLayer` cast inside. The single widening cast
 * happens once in `finalizeComposition()`, through which both factories route
 * their terminal `Layer.mergeAll(...)` result — the WS-5d / §8.1 invariant
 * pinned by `packages/runtime/test/composable-layer-ceiling.test.ts`.
 *
 * Note: `createLightRuntime` does not honor `mcpServers` (its tools gate
 * is `options.enableTools` only). To preserve that behavior, the caller
 * passes `mcpServers: undefined` (or simply omits it via Pick) when
 * invoking from the light runtime path.
 */
/**
 * Isolated empty `ToolService` layer that shadows any parent fiber's
 * `ToolService` when a nested sub-agent runs with `enableTools: false`.
 */
export function buildEmptyToolsLayer(): Layer.Layer<ToolService> {
  return Layer.succeed(ToolService, {
    execute: (input: ToolInput) =>
      Effect.fail(
        new ToolNotFoundError({
          message: `Tool "${input.toolName}" is not available (tools disabled)`,
          toolName: input.toolName,
        }),
      ),
    register: () => Effect.void,
    connectMCPServer: (config) =>
      Effect.fail(
        new MCPConnectionError({
          message: `MCP server "${config.name}" cannot be connected (tools disabled)`,
          serverName: config.name,
          transport: config.transport ?? "stdio",
        }),
      ),
    disconnectMCPServer: () => Effect.void,
    listTools: () => Effect.succeed([]),
    getTool: (name: string) =>
      Effect.fail(
        new ToolNotFoundError({
          message: `Tool "${name}" is not available (tools disabled)`,
          toolName: name,
        }),
      ),
    toFunctionCallingFormat: () => Effect.succeed([]),
    listMCPServers: () => Effect.succeed([]),
    unregisterTool: () => Effect.void,
    listLazyMCPServers: () => Effect.succeed([]),
  });
}

/**
 * Isolated empty `ToolResultCache` layer that shadows any parent fiber's
 * `ToolResultCache` when a nested sub-agent runs with `enableTools: false`.
 */
export function buildEmptyToolResultCacheLayer(): Layer.Layer<ToolResultCache> {
  return Layer.succeed(ToolResultCache, {
    check: () => Effect.succeed(null),
    store: () => Effect.void,
    invalidate: () => Effect.void,
    clear: () => Effect.void,
    getStats: () => Effect.succeed({ entries: 0, totalHits: 0, totalMisses: 0 }),
  });
}

export function buildToolsLayer(
  options: {
    readonly enableTools?: boolean;
    // We only inspect `.length`; the element shape is irrelevant here. Using
    // `unknown` avoids importing MCPServerConfig solely for arity checking
    // and keeps the helper compatible with LightRuntimeOptions (no mcpServers).
    readonly mcpServers?: readonly unknown[] | undefined;
    readonly allowedTools?: readonly string[];
    /** Names kept hidden even when their MCP server is attached. */
    readonly forbiddenTools?: readonly string[];
    /** `.withTools({ riskLevels })` — applied to every definition the service hands out. */
    readonly riskLevels?: ToolRiskLevelOverrides;
    /** When true, return an isolated empty ToolService layer instead of null so nested fibers cannot inherit parent tools. */
    readonly isolateWhenDisabled?: boolean;
  },
  eventBusLayer: Layer.Layer<EventBus>,
): Layer.Layer<ToolService> | null {
  const shouldEnableTools =
    options.enableTools ||
    (options.mcpServers && options.mcpServers.length > 0);
  if (!shouldEnableTools) {
    return options.isolateWhenDisabled === true ? buildEmptyToolsLayer() : null;
  }

  // ToolService requires EventBus; over-provide the runtime's shared
  // EventBus instance so the tool layer joins the runtime's singleton bus.
  // User risk-level overrides are the single application point for
  // `.withTools({ riskLevels })`: every reader of tool definitions in a run
  // (engine listTools → kernel ToolSchema) goes through this service.
  const riskLevels = options.riskLevels;
  const baseToolsLayer =
    riskLevels && Object.keys(riskLevels).length > 0
      ? Layer.effect(
          ToolService,
          ToolService.pipe(Effect.map((ts) => withRiskLevelOverrides(ts, riskLevels))),
        ).pipe(Layer.provide(createToolsLayer()), Layer.provide(eventBusLayer))
      : createToolsLayer().pipe(Layer.provide(eventBusLayer));

  if (options.allowedTools === undefined) {
    return baseToolsLayer;
  }

  // Normalize entries: trim whitespace so typos like `" recall"` don't silently
  // reject the legitimate `recall` tool. Keeping the comparison lenient here is
  // safer than making users debug invisible whitespace; `checkAllowedToolsMismatch`
  // at bootstrap surfaces the normalized→registered match for visibility.
  // Meta-tools (recall, write_result_to_file, brief, pulse, …) bypass the user
  // allowlist at EXECUTION, mirroring the kernel guard's unconditional META_TOOLS
  // bypass (guard.ts:84). Without this, setting an explicit allowedTools silently
  // blocks every meta-tool at ToolService.execute even though it is offered to the
  // model — the bug that hid write_result_to_file behind "not in the allowed tools list".
  const explicitAllowed = options.allowedTools
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  const userAllowed = [...explicitAllowed, ...META_TOOLS];

  return Layer.effect(
    ToolService,
    Effect.gen(function* () {
      // Get the underlying ToolService from the base layer
      const base = yield* ToolService.pipe(Effect.provide(baseToolsLayer));

      // Attached MCP servers' tools join the allowlist (canonical rule in
      // mcp-allowlist.ts), resolved against the live registry on every call so
      // late-connected servers are covered. A forbidden name wins over its entry.
      const forbidden = options.forbiddenTools ?? [];
      const allowedNow = () =>
        explicitAllowed.length === 0
          ? Effect.succeed(new Set(userAllowed.filter((n) => !forbidden.includes(n))))
          : base.listTools().pipe(
              Effect.map(
                (defs) =>
                  new Set(
                    withAttachedMcpTools(userAllowed, defs, forbidden).filter((n) => !forbidden.includes(n)),
                  ),
              ),
            );
      // Fails unless `toolName` may run. A name the allowlist grants only by
      // `<server>/*` may belong to a server that connects on first call, so it
      // passes unregistered. The registry heals near-miss names, so when it
      // resolves the name to another tool, that tool must be allowed itself.
      const requireAllowed = (toolName: string) =>
        Effect.gen(function* () {
          const notAllowed = new ToolNotFoundError({
            message: `Tool "${toolName}" is not in the allowed tools list`,
            toolName,
          });
          const allowed = yield* allowedNow();
          if (allowed.has(toolName)) return;
          if (
            !matchesAllowedTool(toolName, userAllowed) ||
            resolveToolName(toolName, forbidden) !== undefined
          ) {
            return yield* Effect.fail(notAllowed);
          }
          const registered = yield* Effect.option(base.getTool(toolName));
          if (Option.isSome(registered) && !allowed.has(registered.value.name)) {
            return yield* Effect.fail(notAllowed);
          }
        });

      // Spread, so a method added to ToolService is never dropped here.
      return {
        ...base,
        execute: (input: ToolInput) =>
          requireAllowed(input.toolName).pipe(Effect.zipRight(base.execute(input))),
        listTools: (filter?: { category?: string; source?: string; riskLevel?: string }) =>
          Effect.all([base.listTools(filter), allowedNow()]).pipe(
            Effect.map(([tools, allowed]) => tools.filter((t) => allowed.has(t.name))),
          ),
        getTool: (name: string) => requireAllowed(name).pipe(Effect.zipRight(base.getTool(name))),
        toFunctionCallingFormat: () =>
          Effect.all([base.toFunctionCallingFormat(), allowedNow()]).pipe(
            Effect.map(([tools, allowed]) => tools.filter((t) => allowed.has(t.name))),
          ),
      };
    }),
  ).pipe(Layer.provide(baseToolsLayer));
}

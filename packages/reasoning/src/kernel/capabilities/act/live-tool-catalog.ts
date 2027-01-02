/**
 * The one reader of the live MCP tool list. A pass input's schemas are frozen
 * when the pass starts, but an MCP tool can hydrate mid-run; every kernel
 * capability that asks "does this tool exist?" (discover-tools, the think
 * surface, availableToolGuard, the healer) reads the catalog through here.
 */
import { Effect, Option } from "effect";
import { matchesAllowedTool } from "@reactive-agents/tools";
import type { ToolSchema } from "../attend/tool-formatting.js";
import { RunEnvelope } from "../../envelope/run-envelope.js";
import type { KernelInput } from "../../state/kernel-state.js";

/** Tool name used to hydrate a lazy MCP server mid-run. */
const LOAD_MCP_SERVER_TOOL = "load_mcp_server";

/** The slice of ToolService the accessor needs; the kernel's narrow instance type satisfies it. */
export interface LiveToolSource {
  readonly listTools: (filter?: { source?: string }) => Effect.Effect<
    readonly {
      readonly name: string;
      readonly description?: string;
      readonly parameters?: ToolSchema["parameters"];
    }[],
    never
  >;
  readonly listMCPServers?: () => Effect.Effect<
    readonly {
      readonly name: string;
      readonly status?: string;
      readonly tools?: readonly string[];
    }[],
    never
  >;
  readonly listLazyMCPServers?: () => Effect.Effect<readonly string[], never>;
}

/**
 * Canonical `<server>/*` patterns of MCP servers currently available in
 * `ToolService`. Unions connected servers from `listMCPServers()` (status
 * `"connected"` or omitted) with live proxy MCP tools from
 * `listTools({ source: "mcp" })` (for child subagents that register parent MCP
 * proxies without opening their own MCPClient connection), while excluding any
 * server explicitly reported as disconnected or errored in `listMCPServers()`.
 */
export const connectedMcpServerPatterns = (
  toolService: LiveToolSource | undefined,
): Effect.Effect<ReadonlySet<string>, never> => {
  if (toolService === undefined) return Effect.succeed(new Set<string>());
  return Effect.gen(function* () {
    const patterns = new Set<string>();
    const excluded = new Set<string>();

    if (toolService.listMCPServers !== undefined) {
      const servers = yield* toolService
        .listMCPServers()
        .pipe(Effect.catchAllDefect(() => Effect.succeed([] as readonly { readonly name: string; readonly status?: string }[])));
      for (const s of servers) {
        const trimmed = s.name.trim();
        if (trimmed.length === 0) continue;
        if (s.status !== undefined && s.status !== "connected") {
          excluded.add(trimmed);
        } else {
          patterns.add(`${trimmed}/*`);
        }
      }
    }

    const live = yield* toolService
      .listTools({ source: "mcp" })
      .pipe(Effect.catchAllDefect(() => Effect.succeed([] as readonly { readonly name: string }[])));
    for (const t of live) {
      const trimmed = t.name.trim();
      const slash = trimmed.indexOf("/");
      if (slash > 0) {
        const server = trimmed.slice(0, slash);
        if (!excluded.has(server)) patterns.add(`${server}/*`);
      }
    }

    return patterns as ReadonlySet<string>;
  });
};

/**
 * True when `allowedTools` explicitly scopes MCP access to specific server(s)
 * or tool(s) (any `<server>/<pattern>` entry whose server prefix is not `*`).
 * When present, connected sibling MCP servers must NOT be widened into the list.
 */
const hasExplicitMcpScope = (allowedTools: readonly string[]): boolean =>
  allowedTools.some((entry) => {
    const slash = entry.indexOf("/");
    return slash > 0 && entry.slice(0, slash) !== "*";
  });

/**
 * Expand a non-empty `allowedTools` whitelist with `<server>/*` patterns for
 * MCP servers currently connected in `ToolService`.
 *
 * Security invariants:
 *   - No-op when `allowedTools` is undefined or empty.
 *   - No-op when `allowedTools` does NOT permit `load_mcp_server`.
 *   - No-op when `allowedTools` already declares an explicit MCP scope
 *     (`<server>/*` or `<server>/<tool>`) — never leaks sibling MCP servers or
 *     widens a per-tool MCP whitelist.
 *   - No-op when `connectedPatterns` is undefined or empty.
 */
export const expandAllowedWithConnectedMcp = (
  allowedTools: readonly string[] | undefined,
  connectedPatterns: ReadonlySet<string> | undefined,
): readonly string[] | undefined => {
  if (allowedTools === undefined || allowedTools.length === 0) return allowedTools;
  if (!matchesAllowedTool(LOAD_MCP_SERVER_TOOL, allowedTools)) return allowedTools;
  if (hasExplicitMcpScope(allowedTools)) return allowedTools;
  if (connectedPatterns === undefined || connectedPatterns.size === 0) return allowedTools;
  const merged = new Set<string>(allowedTools);
  for (const p of connectedPatterns) merged.add(p);
  return [...merged];
};

/** Optional policy bounds applied to newly discovered live MCP tools in {@link liveToolCatalog}. */
export interface LiveCatalogPolicy {
  readonly allowedTools?: readonly string[];
  readonly forbiddenTools?: readonly string[];
  readonly connectedPatterns?: ReadonlySet<string>;
}

/**
 * `base` merged with the live `source: "mcp"` tools, deduped by name (a live
 * entry wins). Without a ToolService, or when listing fails, returns `base`.
 * When `policy` is supplied, only policy-permitted live MCP tools are admitted.
 */
export const liveToolCatalog = (
  base: readonly ToolSchema[],
  toolService: LiveToolSource | undefined,
  policy?: LiveCatalogPolicy,
): Effect.Effect<readonly ToolSchema[]> =>
  toolService === undefined
    ? Effect.succeed(base)
    : toolService.listTools({ source: "mcp" }).pipe(
        Effect.map((live) => {
          if (live.length === 0) return base;
          const forbidden =
            policy?.forbiddenTools && policy.forbiddenTools.length > 0
              ? new Set(policy.forbiddenTools)
              : undefined;
          const connected = policy?.connectedPatterns;
          const connectedList = connected !== undefined ? [...connected] : undefined;
          const effectiveAllowed =
            policy !== undefined
              ? expandAllowedWithConnectedMcp(policy.allowedTools, connected)
              : undefined;
          const permittedLive = live.filter((t) => {
            if (forbidden?.has(t.name)) return false;
            if (connectedList !== undefined && !matchesAllowedTool(t.name, connectedList)) {
              return false;
            }
            if (
              effectiveAllowed !== undefined &&
              effectiveAllowed.length > 0 &&
              !matchesAllowedTool(t.name, effectiveAllowed)
            ) {
              return false;
            }
            return true;
          });
          if (permittedLive.length === 0) return base;
          return [
            ...new Map<string, ToolSchema>(
              [
                ...base,
                ...permittedLive.map((t) => ({
                  name: t.name,
                  description: t.description ?? "",
                  parameters: t.parameters ?? [],
                })),
              ].map((s) => [s.name, s]),
            ).values(),
          ];
        }),
        Effect.catchAllDefect(() => Effect.succeed(base)),
      );

type GuardInputWithLazy = KernelInput & { readonly lazyMcpServers?: ReadonlySet<string> };

/** Enrich `input` for the guard chain with the live tool catalog and registered lazy MCP server names. */
export const withLiveGuardInput = (
  input: KernelInput,
  allToolSchemas: readonly ToolSchema[],
  toolService: LiveToolSource | undefined,
): Effect.Effect<KernelInput, never> =>
  Effect.gen(function* () {
    const names = new Set<string>();
    if (toolService?.listLazyMCPServers) {
      const registered = yield* toolService.listLazyMCPServers().pipe(
        Effect.catchAllDefect(() => Effect.succeed([] as readonly string[])),
      );
      for (const n of registered) names.add(n);
    }
    const envOpt = yield* Effect.serviceOption(RunEnvelope);
    const available = Option.getOrUndefined(envOpt)?.rails.availableLazyServers?.() ?? [];
    for (const s of available) names.add(s.name);
    const enriched: GuardInputWithLazy = {
      ...input,
      allToolSchemas,
      ...(names.size > 0 ? { lazyMcpServers: names } : {}),
    };
    return enriched;
  });

/** True when `toolName` is `<server>/<tool>` for a registered lazy MCP server. */
export const isRegisteredLazyMcpTool = (toolName: string, input: KernelInput): boolean => {
  const lazy = (input as GuardInputWithLazy).lazyMcpServers;
  if (lazy === undefined || lazy.size === 0) return false;
  const slash = toolName.indexOf("/");
  if (slash <= 0 || slash === toolName.length - 1) return false;
  return lazy.has(toolName.slice(0, slash));
};

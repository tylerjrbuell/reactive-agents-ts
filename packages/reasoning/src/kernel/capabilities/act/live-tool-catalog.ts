/**
 * The one reader of the live MCP tool list. A pass input's schemas are frozen
 * when the pass starts, but an MCP tool can hydrate mid-run; every kernel
 * capability that asks "does this tool exist?" (discover-tools, the think
 * surface, availableToolGuard, the healer) reads the catalog through here.
 */
import { Effect, Option } from "effect";
import type { ToolSchema } from "../attend/tool-formatting.js";
import { RunEnvelope } from "../../envelope/run-envelope.js";
import type { KernelInput } from "../../state/kernel-state.js";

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
  readonly listLazyMCPServers?: () => Effect.Effect<readonly string[], never>;
}

/**
 * `base` merged with the live `source: "mcp"` tools, deduped by name (a live
 * entry wins). Without a ToolService, or when listing fails, returns `base`.
 */
export const liveToolCatalog = (
  base: readonly ToolSchema[],
  toolService: LiveToolSource | undefined,
): Effect.Effect<readonly ToolSchema[]> =>
  toolService === undefined
    ? Effect.succeed(base)
    : toolService.listTools({ source: "mcp" }).pipe(
        Effect.map((live) =>
          live.length === 0
            ? base
            : [
                ...new Map<string, ToolSchema>(
                  [
                    ...base,
                    ...live.map((t) => ({ name: t.name, description: t.description ?? "", parameters: t.parameters ?? [] })),
                  ].map((s) => [s.name, s]),
                ).values(),
              ],
        ),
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

/**
 * The one reader of the live MCP tool list. A pass input's schemas are frozen
 * when the pass starts, but an MCP tool can hydrate mid-run; every kernel
 * capability that asks "does this tool exist?" (discover-tools, the think
 * surface, availableToolGuard, the healer) reads the catalog through here.
 */
import { Effect } from "effect";
import type { ToolSchema } from "../attend/tool-formatting.js";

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

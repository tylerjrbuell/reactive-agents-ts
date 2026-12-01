/**
 * Custom toolsets in the UI: a user's named tool selection (`GET /api/toolsets`) shown beside the
 * framework's built-in aliases in every picker. Selecting one stores its NAME in `tools`; the
 * server expands it when a run or chat session is built (`server/services/custom-toolsets.ts`),
 * so editing a toolset updates every agent, prompt and chat that uses it. Nothing here expands.
 */
import type { ToolPick } from "./builder-tool-picks.js";

/** A saved custom toolset; the server's `GET /api/toolsets` row. */
export interface CustomToolset {
  readonly id: number;
  readonly name: string;
  /** Tool names, framework toolset aliases and `server/tool` MCP names. */
  readonly tools: readonly string[];
  /** Saved MCP servers the toolset attaches. */
  readonly mcpServerIds: readonly string[];
}

/** The toolsets map the pickers read, with each custom toolset added; a built-in name is never overwritten. */
export function mergeCustomToolsets(
  builtin: Readonly<Record<string, readonly string[]>>,
  custom: readonly CustomToolset[],
): Record<string, readonly string[]> {
  const out: Record<string, readonly string[]> = { ...builtin };
  for (const t of custom) if (!Object.hasOwn(out, t.name)) out[t.name] = t.tools;
  return out;
}

/** Names of the custom toolsets in a quick-bar catalog (the ones a picker selects by name). */
export function customToolsetNames(catalog: { readonly customToolsets?: readonly CustomToolset[] }): ReadonlySet<string> {
  return new Set((catalog.customToolsets ?? []).map((t) => t.name));
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A toolset stores server ids; show the server's name (the id only when the server is gone). */
export function toolsetServerName(serverId: string, servers: readonly { readonly serverId: string; readonly name: string }[]): string {
  return servers.find((s) => s.serverId === serverId)?.name ?? serverId;
}

/** Builder Tools-section picks for the custom toolsets: the pick id is the toolset name. */
export function customToolsetPicks(custom: readonly CustomToolset[]): ToolPick[] {
  return custom.map((t): ToolPick => {
    const parts = [plural(t.tools.length, "tool"), ...(t.mcpServerIds.length > 0 ? [plural(t.mcpServerIds.length, "server")] : [])];
    return { id: t.name, label: `${t.name} (${parts.join(", ")})`, icon: "tool" };
  });
}

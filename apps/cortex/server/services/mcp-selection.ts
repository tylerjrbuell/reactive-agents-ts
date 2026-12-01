/**
 * Which MCP servers, and which of their tools, a tool selection names. Pure.
 *
 * The model is the framework's, unchanged: a saved server is "selected" by its id (`mcpServerIds`),
 * and tools of it are named as `server/tool` in the tool list. A server with no tool of it named
 * exposes every tool; naming some makes that list authoritative for the server (the runtime's
 * `withAttachedMcpTools` in `mcp-allowlist.ts` is what filters). This module only reads a selection
 * into that shape, so the build funnel (`custom-toolsets.ts`) and validation share one derivation.
 */

/** A saved MCP server as selection reads it; `tools` are full `server/tool` names from the cache. */
export interface McpServerInfo {
  readonly serverId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly tools: readonly string[];
}

/** One selected server. `tools` is the named subset (`subset`) and empty for a whole server (`all`). */
export interface McpServerSelection {
  readonly serverId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly mode: "all" | "subset";
  readonly tools: readonly string[];
}

/** A selection read against the saved servers. */
export interface McpSelection {
  /** Selected servers: attached ids first (in order), then servers reached only by a named tool. */
  readonly servers: readonly McpServerSelection[];
  /** Attached ids no saved server has. */
  readonly unknownServerIds: readonly string[];
  /** Members that name no saved server's tool (built-ins, aliases, custom tools, a `x/y` of an unknown server). */
  readonly other: readonly string[];
}

/** The server name of a `server/tool` member, or undefined when the name has no server part. */
export function mcpServerNameOf(member: string): string | undefined {
  const i = member.indexOf("/");
  return i > 0 && i < member.length - 1 ? member.slice(0, i) : undefined;
}

/**
 * Read `members` (tool names) and `mcpServerIds` against `servers`.
 *
 * @param members tool names as `AgentConfig.tools` holds them
 * @param mcpServerIds attached saved-server ids
 * @param servers every saved server (enabled or not)
 */
export function mcpSelectionOf(
  members: readonly string[],
  mcpServerIds: readonly string[],
  servers: readonly McpServerInfo[],
): McpSelection {
  const byName = new Map(servers.map((s) => [s.name, s] as const));
  const byId = new Map(servers.map((s) => [s.serverId, s] as const));
  const named = new Map<string, string[]>();
  const other: string[] = [];
  for (const m of new Set(members)) {
    const server = byName.get(mcpServerNameOf(m) ?? "");
    if (!server) {
      other.push(m);
      continue;
    }
    named.set(server.serverId, [...(named.get(server.serverId) ?? []), m]);
  }
  const unknownServerIds: string[] = [];
  const order: string[] = [];
  for (const id of new Set(mcpServerIds)) {
    if (byId.has(id)) order.push(id);
    else unknownServerIds.push(id);
  }
  for (const id of named.keys()) if (!order.includes(id)) order.push(id);
  const selected = order.map((id): McpServerSelection => {
    const s = byId.get(id)!;
    const tools = named.get(id) ?? [];
    return { serverId: id, name: s.name, enabled: s.enabled, mode: tools.length > 0 ? "subset" : "all", tools };
  });
  return { servers: selected, unknownServerIds, other };
}

/**
 * Chosen tools a server's cached tool list does not have (renamed or removed upstream). A server
 * whose cache is empty reports nothing: nothing is known about it yet.
 */
export function staleMcpTools(selection: McpSelection, servers: readonly McpServerInfo[]): string[] {
  const cache = new Map(servers.map((s) => [s.serverId, new Set(s.tools)] as const));
  return selection.servers.flatMap((s) => {
    const have = cache.get(s.serverId);
    return have === undefined || have.size === 0 ? [] : s.tools.filter((t) => !have.has(t));
  });
}

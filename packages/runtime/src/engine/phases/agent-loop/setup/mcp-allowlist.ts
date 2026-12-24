/**
 * Attached-MCP-server visibility under an `allowedTools` allowlist.
 *
 * `allowedTools` is a hard restriction, which used to hide every tool of an
 * attached MCP server unless each `server/tool` name was listed by hand (23
 * Umami tools invisible). Attaching a server is itself the operator's intent to
 * use it, so its tools join the allowlist by default. Two things still narrow:
 *
 *  - an allowlist entry naming that server makes the entries authoritative for
 *    it: `umami/get-stats` grants one tool, `umami/*` grants them all;
 *  - `forbiddenTools` (applied later, last) still hides a tool outright.
 *
 * With no allowlist nothing is restricted, so this is a no-op.
 */
import { matchesAllowedTool, type ToolDefinition } from "@reactive-agents/tools";

const serverOf = (toolName: string): string | undefined => {
  const i = toolName.indexOf("/");
  return i > 0 ? toolName.slice(0, i) : undefined;
};

/**
 * Extend `allowedTools` with the tools of attached MCP servers. A `<server>/*`
 * entry stays in the result, so it also covers a server loaded later in the run.
 *
 * @param allowedTools resolved, trimmed allowlist (empty = unrestricted, returned as-is)
 * @param toolDefs registered tool definitions for the run
 * @param forbiddenTools names that must stay hidden
 */
export const withAttachedMcpTools = (
  allowedTools: readonly string[],
  toolDefs: readonly ToolDefinition[],
  forbiddenTools: readonly string[] | undefined,
): readonly string[] => {
  if (allowedTools.length === 0) return allowedTools;
  const restrictedServers = new Set<string>();
  for (const name of allowedTools) {
    const server = serverOf(name);
    if (server !== undefined) restrictedServers.add(server);
  }
  const forbidden = new Set(forbiddenTools ?? []);
  const have = new Set(allowedTools);
  const added: string[] = [];
  for (const def of toolDefs) {
    if (def.source !== "mcp" || have.has(def.name) || forbidden.has(def.name)) continue;
    const server = serverOf(def.name);
    if (server !== undefined && restrictedServers.has(server) && !matchesAllowedTool(def.name, allowedTools)) continue;
    added.push(def.name);
  }
  return added.length === 0 ? allowedTools : [...allowedTools, ...added];
};

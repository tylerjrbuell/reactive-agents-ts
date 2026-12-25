/**
 * governance/allowed-tools-match.ts — the one rule for matching a tool name
 * against an `allowedTools` list.
 *
 * Narrower than the policy globs of `matchToolPolicyPattern`: `<server>/*` is
 * the only wildcard here, so a bare `*` never opens the whole tool catalog.
 */

/**
 * Does `toolName` match any entry in `allowed`?
 *
 * An entry matches in one of two ways:
 *   - exactly: `file-read` matches `file-read`;
 *   - by MCP server: `<server>/*` matches every `<server>/<tool>` of that
 *     server, never the bare `<server>/` or a tool of another server.
 *
 * Any other `*` is an ordinary character. An empty list matches nothing; a
 * caller for which an empty list means "no restriction" checks that first.
 * Entries are compared as given, so callers trim them.
 *
 * @param toolName - Concrete tool name to test
 * @param allowed - Allow-list entries: exact names or `<server>/*`
 * @returns `true` if at least one entry matches
 *
 * @example
 * ```ts
 * matchesAllowedTool("matrix/echo", ["matrix/*"]); // true
 * matchesAllowedTool("matrix/echo", ["mat/*"]); // false
 * ```
 */
export function matchesAllowedTool(toolName: string, allowed: readonly string[]): boolean {
  for (const entry of allowed) {
    if (entry === toolName) return true;
    if (entry.endsWith("/*")) {
      const prefix = entry.slice(0, -1); // keeps trailing "/"
      if (toolName.startsWith(prefix) && toolName.length > prefix.length) return true;
    }
  }
  return false;
}

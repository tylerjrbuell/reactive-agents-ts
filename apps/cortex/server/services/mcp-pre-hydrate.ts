/**
 * C2 deterministic pre-loop strict lazy MCP matcher and auto-hydrator.
 *
 * Before iteration 1, checks the user's task text for an unambiguous standalone
 * mention of an enabled unloaded lazy MCP server name (never matching inside
 * repo slugs like `owner/reactive-agents-ts`, URL paths, or hyphenated/dotted
 * identifiers, and never using fuzzy lexical overlap). On a match, auto-hydrates
 * that server live and returns its top-ranked tool names so they are exposed on
 * the iter-0 toolSurface (recorded via ToolSurfaceResolved). Non-pinned servers
 * without an explicit standalone mention stay lazy.
 */
import type { getChatTurns } from "../db/chat-queries.js";
import {
  buildMcpServerCatalog,
  type HydrateMcpServerResult,
  type McpLazyTurnState,
  type McpServerCatalogEntry,
} from "./mcp-lazy-loader.js";

type LazyMcpDb = Parameters<typeof getChatTurns>[0];

const MAX_PREHYDRATED_SERVERS_PER_TURN = 2;
const MAX_PREHYDRATED_TOOLS_PER_SERVER = 6;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pure deterministic matcher over unloaded enabled lazy MCP servers.
 * Returns at most {@link MAX_PREHYDRATED_SERVERS_PER_TURN} servers whose exact
 * name appears as a standalone mention in `task` (bounded away from repo slugs,
 * URLs, and hyphenated/dotted identifiers). Non-pinned servers without a strict
 * standalone mention remain lazy.
 */
export function matchHighConfidenceLazyServers(
  task: string,
  catalog: readonly McpServerCatalogEntry[],
  loadedServerIds: ReadonlySet<string> = new Set(),
): readonly McpServerCatalogEntry[] {
  const trimmed = task.trim();
  if (!trimmed) return [];
  const matches: McpServerCatalogEntry[] = [];

  for (const entry of catalog) {
    if (!entry.enabled || entry.toolCount === 0 || loadedServerIds.has(entry.serverId)) continue;
    const nameKey = entry.name.trim();
    if (!nameKey) continue;

    // Strict standalone server-name boundary: disallow adjacent identifier,
    // hyphen, slash, `@`, or dotted-identifier characters (e.g. `owner/repo-ts`,
    // `reactive-agents-docs-v2`, `github.com`), while still allowing sentence
    // punctuation like `"Use context7."` or `"(context7)"`.
    const nameRe = new RegExp(
      `(?<![a-z0-9_./@-])${escapeRegExp(nameKey)}(?![a-z0-9_/@-]|\\.[a-z0-9_])`,
      "i",
    );
    if (nameRe.test(trimmed)) {
      matches.push(entry);
      if (matches.length >= MAX_PREHYDRATED_SERVERS_PER_TURN) break;
    }
  }

  return matches;
}

/**
 * Run C2 deterministic pre-loop auto-hydration before iter 1.
 * Returns the qualified tool names hydrated so the caller can expose them on
 * the iter-0 toolSurface. Control tasks with no match perform 0 connects.
 */
export async function preHydrateMatchedMcpServers(params: {
  readonly db: LazyMcpDb;
  readonly sessionId: string;
  readonly task: string;
  readonly state: McpLazyTurnState;
  readonly loadedServerIds: ReadonlySet<string>;
  readonly hydrateServer: (serverId: string) => Promise<HydrateMcpServerResult>;
  readonly onHydrationStatus?: (serverId: string, status: "pending" | "mounted" | "failed", error?: string) => void;
}): Promise<{ readonly hydratedServerIds: readonly string[]; readonly tools: readonly string[] }> {
  const catalog = buildMcpServerCatalog(params.db);
  const matches = matchHighConfidenceLazyServers(params.task, catalog, params.loadedServerIds);
  if (matches.length === 0) return { hydratedServerIds: [], tools: [] };

  const hydratedServerIds: string[] = [];
  const tools: string[] = [];
  for (const server of matches) {
    params.onHydrationStatus?.(server.serverId, "pending");
    const res = await params.hydrateServer(server.serverId);
    if (!res.ok) {
      params.onHydrationStatus?.(server.serverId, "failed", res.error);
      continue;
    }
    params.state.load(params.sessionId, server.serverId);
    params.state.recordAttached(params.sessionId, server.serverId, res.tools);
    params.onHydrationStatus?.(server.serverId, "mounted");
    hydratedServerIds.push(server.serverId);
    const qualified = res.tools
      .map((t) => (t.includes("/") ? t : `${res.serverName}/${t}`))
      .slice(0, MAX_PREHYDRATED_TOOLS_PER_SERVER);
    tools.push(...qualified);
  }
  return { hydratedServerIds, tools };
}

/**
 * C2 deterministic pre-loop high-confidence lazy MCP matcher and auto-hydrator.
 *
 * Before iteration 1, scores the user's task text against cached lazy MCP
 * server manifests (explicit server name mention or strong lexical overlap on
 * cached tool names / descriptions). On a high-confidence match, auto-hydrates
 * that server live and returns its top-ranked tool names so they are exposed on
 * the iter-0 toolSurface (recorded via ToolSurfaceResolved). Control tasks with
 * no match incur 0 extra MCP connections.
 */
import type { getChatTurns } from "../db/chat-queries.js";
import {
  buildMcpServerCatalog,
  type HydrateMcpServerResult,
  type McpLazyTurnState,
  type McpServerCatalogEntry,
} from "./mcp-lazy-loader.js";

type LazyMcpDb = Parameters<typeof getChatTurns>[0];

const GENERIC_TASK_TOKENS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "over", "under",
  "what", "when", "where", "which", "how", "can", "you", "please", "help", "about",
  "tool", "tools", "mcp", "server", "servers", "get", "set", "list", "read", "write",
  "create", "update", "delete", "fetch", "call", "run", "find", "show", "search",
  "open", "close", "make", "check", "use", "using", "give", "tell",
]);

const MAX_PREHYDRATED_SERVERS_PER_TURN = 2;
const MAX_PREHYDRATED_TOOLS_PER_SERVER = 6;

function tokenizeCapability(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || GENERIC_TASK_TOKENS.has(raw)) continue;
    out.add(raw);
    if (raw.endsWith("s") && raw.length >= 4 && !raw.endsWith("ss")) {
      out.add(raw.slice(0, -1));
    }
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pure deterministic high-confidence matcher over unloaded enabled lazy MCP
 * servers. Returns at most {@link MAX_PREHYDRATED_SERVERS_PER_TURN} servers
 * whose name is explicitly mentioned in `task` OR whose cached tool names and
 * summary share at least 2 distinct non-generic capability tokens with `task`.
 */
export function matchHighConfidenceLazyServers(
  task: string,
  catalog: readonly McpServerCatalogEntry[],
  loadedServerIds: ReadonlySet<string> = new Set(),
): readonly McpServerCatalogEntry[] {
  const trimmed = task.trim();
  if (!trimmed) return [];
  const taskTokens = tokenizeCapability(trimmed);
  const scored: Array<{ readonly entry: McpServerCatalogEntry; readonly score: number; readonly idx: number }> = [];

  for (let i = 0; i < catalog.length; i++) {
    const entry = catalog[i]!;
    if (!entry.enabled || entry.toolCount === 0 || loadedServerIds.has(entry.serverId)) continue;
    const nameKey = entry.name.trim();
    if (!nameKey) continue;

    // Signal 1: explicit server name mention (word boundary)
    const nameRe = new RegExp(`\\b${escapeRegExp(nameKey)}\\b`, "i");
    if (nameRe.test(trimmed)) {
      scored.push({ entry, score: 100, idx: i });
      continue;
    }

    // Signal 2: high-confidence lexical overlap (>= 2 distinct capability tokens)
    if (taskTokens.size === 0) continue;
    const serverTokens = tokenizeCapability(`${entry.sampleTools.join(" ")} ${entry.summary}`);
    let overlap = 0;
    for (const tok of taskTokens) {
      if (serverTokens.has(tok)) overlap += 1;
    }
    if (overlap >= 2) {
      scored.push({ entry, score: overlap, idx: i });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored.slice(0, MAX_PREHYDRATED_SERVERS_PER_TURN).map((s) => s.entry);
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
    params.onHydrationStatus?.(server.serverId, "mounted");
    hydratedServerIds.push(server.serverId);
    const qualified = res.tools
      .map((t) => (t.includes("/") ? t : `${res.serverName}/${t}`))
      .slice(0, MAX_PREHYDRATED_TOOLS_PER_SERVER);
    tools.push(...qualified);
  }
  return { hydratedServerIds, tools };
}

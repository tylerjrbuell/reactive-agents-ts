import type { AvailableLazyServer, DiscoverableTool, DiscoverToolsState } from "./discover-tools.js";
import { hasMcpQueryTerm, normalizeSep } from "./discover-tools-ranking.js";

const GENERIC_HINT_TOKENS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "over", "under",
  "tool", "tools", "mcp", "server", "servers", "cached", "available", "use", "using",
  "get", "set", "list", "read", "write", "create", "update", "delete", "fetch",
  "call", "run", "find", "show", "help", "search", "open", "close", "make",
]);

function extractCapabilityTokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[\s,._\-/:;()]+/)) {
    if (raw.length < 3 || GENERIC_HINT_TOKENS.has(raw)) continue;
    out.push(raw);
    if (raw.endsWith("s") && raw.length >= 4 && !raw.endsWith("ss")) {
      out.push(raw.slice(0, -1));
    }
  }
  return out;
}

function serverCapabilityTokens(server: AvailableLazyServer): Set<string> {
  const tokens = new Set<string>();
  if (server.summary) {
    for (const t of extractCapabilityTokens(server.summary)) tokens.add(t);
  }
  if (server.sampleTools) {
    for (const toolName of server.sampleTools) {
      const stripped = toolName.includes("/") ? toolName.slice(toolName.indexOf("/") + 1) : toolName;
      for (const t of extractCapabilityTokens(stripped)) tokens.add(t);
    }
  }
  return tokens;
}

/**
 * Hint lines for unloaded/pending/failed lazy MCP servers matching the query,
 * requested names, or cached server `summary`/`sampleTools` capability tokens,
 * plus any `loadToolName`s to auto-disclose into `discoveredRef`.
 */
export function lazyServerHints(
  state: DiscoverToolsState,
  inputs: readonly string[],
  all: readonly DiscoverableTool[] = [],
  matchedTools: readonly DiscoverableTool[] = [],
  includeAllPendingOrFailed = false,
): { readonly lines: readonly string[]; readonly autoDisclose: readonly string[]; readonly hasPendingOrFailed: boolean } {
  const servers = state.availableLazyServers?.() ?? [];
  if (servers.length === 0) return { lines: [], autoDisclose: [], hasPendingOrFailed: false };
  const catalogNames = new Set(all.map((t) => t.name));
  const loadedPrefixes = new Set(all.flatMap((t) => { const i = t.name.indexOf("/"); return i > 0 ? [t.name.slice(0, i).toLowerCase()] : []; }));
  const matchedPrefixes = new Set(matchedTools.flatMap((t) => {
    const lower = t.name.toLowerCase();
    const out = lower.length > 0 ? [lower] : [];
    const slash = lower.indexOf("/");
    if (slash > 0) out.push(lower.slice(0, slash));
    const dash = lower.search(/[-_]/);
    if (dash > 0) out.push(lower.slice(0, dash));
    return out;
  }));
  const needles = new Set<string>();
  const normalizedNeedles = new Set<string>();
  const queryCapTokens = new Set<string>();
  let mentionsMcpTerms = false;
  for (const raw of inputs) {
    const lower = raw.toLowerCase().trim();
    if (!lower) continue;
    if (hasMcpQueryTerm(lower)) mentionsMcpTerms = true;
    needles.add(lower);
    const normWhole = normalizeSep(lower);
    if (normWhole.length >= 2) normalizedNeedles.add(normWhole);
    const slash = lower.indexOf("/");
    if (slash > 0) {
      const prefix = lower.slice(0, slash);
      needles.add(prefix);
      const normPrefix = normalizeSep(prefix);
      if (normPrefix.length >= 2) normalizedNeedles.add(normPrefix);
    }
    for (const word of lower.split(/[\s,]+/)) {
      const cleaned = word.replace(/^[*'"`(\[]+|[*'"`)\]]+$/g, "");
      if (cleaned.length < 2) continue;
      needles.add(cleaned);
      const normWord = normalizeSep(cleaned);
      if (normWord.length >= 2) normalizedNeedles.add(normWord);
      const wordSlash = cleaned.indexOf("/");
      if (wordSlash > 0) {
        const prefix = cleaned.slice(0, wordSlash);
        needles.add(prefix);
        const normPrefix = normalizeSep(prefix);
        if (normPrefix.length >= 2) normalizedNeedles.add(normPrefix);
      }
    }
    for (const tok of lower.split(/[\s,/_\-*]+/)) {
      if (tok.length >= 2) {
        needles.add(tok);
        normalizedNeedles.add(tok);
      }
    }
    for (const tok of extractCapabilityTokens(lower)) queryCapTokens.add(tok);
  }

  const matched: Array<{ readonly server: AvailableLazyServer; readonly score: number; readonly index: number }> = [];
  const seen = new Set<string>();
  const fallbackUnloaded: Array<{ readonly server: AvailableLazyServer; readonly index: number }> = [];
  for (let i = 0; i < servers.length; i++) {
    const s = servers[i]!;
    const key = s.name.toLowerCase().trim();
    if (!key || seen.has(key) || loadedPrefixes.has(key) || matchedPrefixes.has(key)) continue;
    const status = s.status ?? "unloaded";
    const normKey = normalizeSep(key);
    const directHit = needles.has(key) || (normKey.length >= 2 && normalizedNeedles.has(normKey));
    let score = directHit ? 100 : 0;
    if (!directHit && queryCapTokens.size > 0) {
      const capTokens = serverCapabilityTokens(s);
      for (const tok of queryCapTokens) {
        if (capTokens.has(tok)) score += 1;
      }
    }
    if (score === 0 && !(includeAllPendingOrFailed && (status === "pending" || status === "failed"))) {
      if (mentionsMcpTerms && status === "unloaded") {
        fallbackUnloaded.push({ server: s, index: i });
      }
      continue;
    }
    seen.add(key);
    matched.push({ server: s, score, index: i });
  }
  if (matched.length === 0 && mentionsMcpTerms && fallbackUnloaded.length > 0) {
    for (const entry of fallbackUnloaded.slice(0, 5)) {
      matched.push({ server: entry.server, score: 1, index: entry.index });
    }
  }

  matched.sort((a, b) => b.score - a.score || a.index - b.index);

  const lines: string[] = [], autoDisclose: string[] = [];
  let hasPendingOrFailed = false;
  for (const { server: s } of matched) {
    const status = s.status ?? "unloaded";
    const samplePart = s.sampleTools && s.sampleTools.length > 0
      ? `: ${s.sampleTools.slice(0, 4).join(", ")}`
      : "";
    const countPart = s.toolCount !== undefined
      ? ` (${s.toolCount} ${s.toolCount === 1 ? "tool" : "tools"}${samplePart})`
      : samplePart ? ` (${s.sampleTools!.slice(0, 4).join(", ")})` : "";
    const loadTool = s.loadToolName ?? "load_mcp_server";
    const loadParam = s.loadToolParam ?? "name";
    if (status === "pending") {
      hasPendingOrFailed = true;
      lines.push(`Lazy MCP server '${s.name}'${countPart} was requested via ${loadTool} but is NOT mounted in the live tool catalog yet (pending hydration).`);
    } else if (status === "failed") {
      hasPendingOrFailed = true;
      lines.push(`Lazy MCP server '${s.name}'${countPart} failed to connect mid-run${s.error ? `: ${s.error}` : ""}. Inform the user rather than retrying nonexistent tools.`);
    } else {
      lines.push(`Lazy MCP server '${s.name}'${countPart} is available but NOT loaded yet. Call ${loadTool}({ ${loadParam}: '${s.name}' }) to load it so its tools become available.`);
      if (catalogNames.has(loadTool) && !autoDisclose.includes(loadTool)) autoDisclose.push(loadTool);
    }
  }
  return { lines, autoDisclose, hasPendingOrFailed };
}

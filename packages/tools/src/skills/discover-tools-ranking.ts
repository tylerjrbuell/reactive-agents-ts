/**
 * Pure lexical tokenization, normalization, and query ranking for discover-tools.
 *
 * Extracted from `discover-tools.ts` to keep the handler module under the
 * 1,000-LOC ceiling while preserving exact-name, separator-normalized,
 * camelCase, plural-normalized, and domain-synonym matching.
 */

export interface RankableTool {
  readonly name: string;
  readonly description: string;
}

export interface ScoredTool<T extends RankableTool = RankableTool> {
  readonly tool: T;
  readonly score: number;
  readonly nameHits: number;
}

/**
 * Wire form of a tool name: providers reject characters outside
 * `[a-zA-Z0-9_-]`, so the model sees `server/tool` as `server_tool`. Same rule
 * as the kernel's sanitizeToolName (tools cannot import reasoning).
 */
export function wireName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** Lowercased query tokens, split on whitespace and commas. One splitter for naming and ranking. */
export function queryTokens(query: string): readonly string[] {
  return query.toLowerCase().split(/[\s,]+/).filter((t) => t.length > 0);
}

/** Query pieces: whole query plus its tokens, lowercased. */
export function queryPieces(query: string): readonly string[] {
  return [query.toLowerCase(), ...queryTokens(query)];
}

/** Collapse separator characters (`/`, `_`, `-`) into single `-`. */
export function normalizeSep(raw: string): string {
  return raw.toLowerCase().trim().replace(/[/_-]+/g, "-").replace(/^-|-$/g, "");
}

/** Collapse a duplicated leading server prefix (`srv-srv-foo` -> `srv-foo`). */
export function dedupLeadingPrefix(sepNorm: string): string {
  const parts = sepNorm.split("-");
  if (parts.length >= 3 && parts[0] === parts[1]) {
    return parts.slice(1).join("-");
  }
  return sepNorm;
}

/** Canonical and normalized lookup keys for a catalog tool name. */
export function toolMatchKeys(name: string): ReadonlySet<string> {
  const lower = name.toLowerCase();
  const sep = normalizeSep(name);
  return new Set([lower, wireName(lower), sep, dedupLeadingPrefix(sep)]);
}

/** Canonical and normalized lookup keys for a user/model-supplied token. */
export function tokenMatchKeys(token: string): readonly string[] {
  const lower = token.toLowerCase().trim();
  const sep = normalizeSep(token);
  return [lower, sep, dedupLeadingPrefix(sep)];
}

/**
 * Split query on whitespace/commas, then split each token on `[-_/]` and
 * camelCase boundaries, lowercased and deduplicated (length >= 2).
 */
export function splitQuerySubtokens(query: string): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of query.split(/[\s,]+/)) {
    if (raw.length === 0) continue;
    const pieces = raw
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .toLowerCase()
      .split(/[-_/\s]+/);
    for (const part of pieces) {
      if (part.length < 2 || seen.has(part)) continue;
      seen.add(part);
      out.push(part);
    }
  }
  return out;
}

const PLURAL_EXCEPTIONS = new Set([
  "as", "is", "us", "was", "has", "his", "this", "thus", "plus", "bus", "gas",
  "status", "alias", "basis", "class", "pass", "less", "mess", "loss", "boss",
  "cross", "glass", "grass", "press", "stress", "access", "process", "address",
  "success", "express", "progress", "harness", "business", "analysis", "series",
  "species", "news", "lens", "ops", "cors", "https", "tls", "dns", "aws", "css",
  "js", "ts", "os", "ms", "fs", "ps", "rs",
]);

/** Basic English plural -> singular normalization preserving short and special `-s` words. */
export function singularizeToken(token: string): string {
  if (token.length <= 3 || PLURAL_EXCEPTIONS.has(token)) return token;
  if (token.endsWith("ss") || token.endsWith("us") || token.endsWith("is")) return token;
  if (token.endsWith("ies") && token.length > 4) {
    return `${token.slice(0, -3)}y`;
  }
  if (/(ches|shes|xes|zes)$/.test(token) && token.length > 4) {
    return token.slice(0, -2);
  }
  if (token.endsWith("s")) {
    return token.slice(0, -1);
  }
  return token;
}

/** Compact synonym expansion so natural queries match canonical tool names. */
const QUERY_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  worker: ["agent", "subagent"],
  subagent: ["agent", "worker"],
  agent: ["worker", "subagent"],
  launch: ["spawn"],
  fork: ["spawn"],
  delegate: ["spawn", "agent"],
  spawn: ["launch", "fork"],
  crypto: ["cryptocurrency", "bitcoin", "btc", "eth", "coin"],
  cryptocurrency: ["crypto", "bitcoin", "btc", "eth", "coin"],
  bitcoin: ["crypto", "btc", "coin"],
  btc: ["crypto", "bitcoin", "coin"],
  eth: ["crypto", "ethereum", "coin"],
  ethereum: ["crypto", "eth", "coin"],
  price: ["market", "quote", "ticker", "rate"],
  market: ["price", "quote", "ticker"],
  quote: ["price", "market", "ticker"],
  ticker: ["price", "market", "quote"],
};

export interface RankByQueryOptions {
  /** Extra MCP loader tool names (beyond default `load_mcp_server`) to boost on MCP queries. */
  readonly mcpLoaderNames?: ReadonlySet<string>;
  /** Registered unloaded lazy MCP server names; matching one in the query boosts the loader tool. */
  readonly lazyServerNames?: readonly string[];
}

/** Query terms that indicate intent to connect or load an MCP server. */
const MCP_QUERY_TERMS = new Set(["mcp", "server", "connect", "load"]);

/** True when any query subtoken (raw or singularized) is an MCP server-loading term. */
export function hasMcpQueryTerm(query: string): boolean {
  for (const tok of splitQuerySubtokens(query)) {
    if (MCP_QUERY_TERMS.has(tok) || MCP_QUERY_TERMS.has(singularizeToken(tok))) {
      return true;
    }
  }
  return false;
}

/** True when a tool name is the MCP server loader (`load_mcp_server` or a configured loader name). */
export function isMcpLoaderToolName(name: string, extraLoaderNames?: ReadonlySet<string>): boolean {
  if (extraLoaderNames?.has(name)) return true;
  return normalizeSep(name) === "load-mcp-server";
}

/** True when the query references any registered lazy MCP server name (exact, prefix, or separator-normalized). */
export function queryMatchesLazyServerName(
  query: string,
  lazyServerNames: readonly string[] | undefined,
): boolean {
  if (!lazyServerNames || lazyServerNames.length === 0) return false;
  const normalizedNeedles = new Set<string>();
  const lower = query.toLowerCase().trim();
  if (lower.length > 0) {
    normalizedNeedles.add(normalizeSep(lower));
    for (const raw of lower.split(/[\s,]+/)) {
      const cleaned = raw.replace(/^[*'"`(\[]+|[*'"`)\]]+$/g, "");
      if (cleaned.length < 2) continue;
      normalizedNeedles.add(normalizeSep(cleaned));
      const slash = cleaned.indexOf("/");
      if (slash > 0) normalizedNeedles.add(normalizeSep(cleaned.slice(0, slash)));
    }
  }
  for (const serverName of lazyServerNames) {
    const norm = normalizeSep(serverName);
    if (norm.length >= 2 && normalizedNeedles.has(norm)) return true;
  }
  return false;
}

/**
 * Rank tools by query relevance. Cheap deterministic scorer:
 *   +5 query is substring of name (raw or separator-normalized), or a raw query
 *      token equals the canonical/wire/normalized name
 *   +3 query is substring of description (case-insensitive)
 *   +1 per split/singularized/synonym query token that appears in name+description
 *   +2 bonus when 2+ query tokens match in the tool name/namespace
 *   +6 boost for MCP loader tool when query contains MCP terms or a lazy server name
 * Tie-break: more name/namespace token hits first, then shorter name first.
 *
 * Returns the score alongside each tool so the handler can apply a relevance
 * FLOOR — a single incidental common-token hit (score 1) is not a match.
 */
export function rankByQuery<T extends RankableTool>(
  tools: readonly T[],
  query: string,
  options?: RankByQueryOptions,
): readonly ScoredTool<T>[] {
  const q = query.toLowerCase();
  const queryNorm = normalizeSep(q);
  const rawTokens = queryTokens(query).filter((t) => t.length >= 2);
  const subtokens = splitQuerySubtokens(query);
  const queryNormKeys = new Set([q, ...tokenMatchKeys(q), ...rawTokens.flatMap(tokenMatchKeys)]);
  const boostMcpLoader =
    hasMcpQueryTerm(query) || queryMatchesLazyServerName(query, options?.lazyServerNames);
  const scored = tools.map((t) => {
    const name = t.name.toLowerCase();
    const nameNorm = normalizeSep(t.name);
    const desc = t.description.toLowerCase();
    const matchKeys = toolMatchKeys(t.name);
    let score = 0;
    let nameHits = 0;
    if (name.includes(q)) score += 5;
    else if (queryNorm.length >= 2 && nameNorm.includes(queryNorm)) score += 5;
    else if (rawTokens.includes(name)) score += 5;
    else if (rawTokens.includes(wireName(name)) || q === wireName(name)) score += 5;
    else if ([...matchKeys].some((k) => queryNormKeys.has(k))) score += 5;
    if (desc.includes(q)) score += 3;
    if (boostMcpLoader && isMcpLoaderToolName(t.name, options?.mcpLoaderNames)) {
      score += 6;
      nameHits += 2;
    }
    for (const tok of subtokens) {
      const singular = singularizeToken(tok);
      const forms = singular !== tok ? [tok, singular] : [tok];
      if (forms.some((f) => name.includes(f))) {
        score += 1;
        nameHits += 1;
      } else if (forms.some((f) => desc.includes(f))) {
        score += 1;
      } else {
        const syns = QUERY_SYNONYMS[tok] ?? (singular !== tok ? QUERY_SYNONYMS[singular] : undefined);
        if (syns !== undefined) {
          if (syns.some((syn) => name.includes(syn))) {
            score += 1;
            nameHits += 1;
          } else if (syns.some((syn) => desc.includes(syn))) {
            score += 1;
          }
        }
      }
    }
    if (nameHits >= 2) score += 2;
    return { tool: t, score, nameHits };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.nameHits !== a.nameHits) return b.nameHits - a.nameHits;
      return a.tool.name.length - b.tool.name.length;
    });
}

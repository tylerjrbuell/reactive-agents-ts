/**
 * Resolve the tool names a parent hands a sub-agent (`spawn-agent` /
 * `spawn-agents` `tools`, a `.withAgentTool` per-call `tools` arg) against the
 * tools the child will really have, BEFORE they become its `allowedTools` /
 * `requiredTools`.
 *
 * Census 2026-11-10: all 19 wrong-name tool failures were depth-1 children. The
 * parent passed `umami_get_website_stats` (providers forbid `/`, so the model
 * writes `_`); the child's allowlist kept it verbatim, matched no registered
 * tool, and the child ran with an empty toolbox while its contract demanded the
 * missing tool. It could only fail.
 *
 * One home for both delegation paths (`sub-agent-executor.ts`,
 * `local-agent-tools.ts`). The matcher itself is `resolveToolName` from
 * `@reactive-agents/tools` (separator / case only, ambiguity-safe); a toolset
 * alias (`web`, `git`) still expands the way `builtins` does.
 */
import {
  ALWAYS_INCLUDE_TOOLS,
  BUILTIN_TOOL_NAMES,
  resolveBuiltinSelection,
  resolveToolName,
  type SubAgentResult,
} from "@reactive-agents/tools";
import { META_TOOLS } from "@reactive-agents/reasoning";

/** Outcome of resolving a sub-agent's requested tool names. */
export interface SubAgentToolResolution {
  /** Real tool names, deduplicated, request order kept. */
  readonly tools: readonly string[];
  /** Names that resolved to a different real name (`umami_x` to `umami/x`). */
  readonly corrected: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  /** Names that matched no tool, or more than one (ambiguous: never guessed). */
  readonly unresolved: readonly string[];
  /**
   * Tools expanded from an MCP server prefix (`<server>` or `<server>/*`) rather
   * than named individually. Used so server-scoped children get all permitted
   * tools in `allowedTools` without being required to call every tool on the server.
   */
  readonly expandedFromPrefix?: readonly string[];
}

/** A requested entry matching a registered, not-yet-loaded lazy MCP server. */
export interface LazyMCPServerMatch {
  readonly serverName: string;
  /** True when requested as a server scope (`<server>` / `<server>/*`) rather than one specific tool. */
  readonly isServerScope: boolean;
  /** Concrete `<server>/<tool>` names explicitly requested (empty for server scopes). */
  readonly explicitToolNames: readonly string[];
}

const MAX_UNRESOLVED_SUMMARY_CHARS = 350;

const normalizeSegment = (s: string): string => s.toLowerCase().replace(/[-_]+/g, "_");

const groupMcpToolsByServer = (
  available: ReadonlySet<string>,
): ReadonlyMap<string, readonly string[]> => {
  const map = new Map<string, string[]>();
  for (const tool of available) {
    const slash = tool.indexOf("/");
    if (slash <= 0) continue;
    const server = tool.slice(0, slash);
    const list = map.get(server);
    if (list) list.push(tool);
    else map.set(server, [tool]);
  }
  for (const list of map.values()) list.sort();
  return map;
};

const matchMcpServerPrefix = (
  name: string,
  byServer: ReadonlyMap<string, readonly string[]>,
): readonly string[] | undefined => {
  let candidate: string | undefined;
  if (name.endsWith("/*")) candidate = name.slice(0, -2);
  else if (name.endsWith("/")) candidate = name.slice(0, -1);
  else if (!name.includes("/")) candidate = name;
  if (!candidate) return undefined;

  const exact = byServer.get(candidate);
  if (exact !== undefined) return exact;

  const normCandidate = normalizeSegment(candidate);
  let matched: readonly string[] | undefined;
  for (const [server, tools] of byServer) {
    if (normalizeSegment(server) === normCandidate) {
      if (matched !== undefined) return undefined;
      matched = tools;
    }
  }
  return matched;
};

/**
 * Identify registered lazy MCP servers referenced by `requested` that are not
 * yet loaded in `loadedMcpServers` and do not already resolve in `available`. Pure.
 */
export const matchLazyMCPServers = (
  requested: readonly string[],
  lazyServers: readonly string[],
  loadedMcpServers: ReadonlySet<string>,
  available: ReadonlySet<string>,
): readonly LazyMCPServerMatch[] => {
  const unloaded = lazyServers.filter((s) => !loadedMcpServers.has(s));
  if (unloaded.length === 0) return [];
  const byServer = new Map<string, { isServerScope: boolean; explicitToolNames: Set<string> }>();

  const record = (serverName: string, isServerScope: boolean, explicitTool?: string): void => {
    const existing = byServer.get(serverName);
    if (existing) {
      if (isServerScope) existing.isServerScope = true;
      if (explicitTool !== undefined) existing.explicitToolNames.add(explicitTool);
    } else {
      byServer.set(serverName, {
        isServerScope,
        explicitToolNames: new Set(explicitTool !== undefined ? [explicitTool] : []),
      });
    }
  };

  const findUniqueServer = (candidate: string): string | undefined => {
    if (unloaded.includes(candidate)) return candidate;
    const norm = normalizeSegment(candidate);
    const hits = unloaded.filter((s) => normalizeSegment(s) === norm);
    return hits.length === 1 ? hits[0] : undefined;
  };

  for (const raw of requested) {
    const name = raw.trim();
    if (name.length === 0) continue;
    if (resolveToolName(name, available) !== undefined) continue;

    if (name.endsWith("/*") || name.endsWith("/")) {
      const candidate = name.endsWith("/*") ? name.slice(0, -2) : name.slice(0, -1);
      const srv = candidate.length > 0 ? findUniqueServer(candidate) : undefined;
      if (srv !== undefined) record(srv, true);
      continue;
    }
    const slash = name.indexOf("/");
    if (slash > 0) {
      const srv = findUniqueServer(name.slice(0, slash));
      if (srv !== undefined) {
        const sub = name.slice(slash + 1);
        record(srv, false, sub.length > 0 ? `${srv}/${sub}` : undefined);
      }
      continue;
    }
    const direct = findUniqueServer(name);
    if (direct !== undefined) {
      record(direct, true);
      continue;
    }
    const normName = normalizeSegment(name);
    const prefixHits = unloaded.filter((s) => normName.startsWith(`${normalizeSegment(s)}_`));
    if (prefixHits.length === 1) {
      record(prefixHits[0]!, true);
    }
  }

  return [...byServer.entries()].map(([serverName, entry]) => ({
    serverName,
    isServerScope: entry.isServerScope,
    explicitToolNames: [...entry.explicitToolNames],
  }));
};

/**
 * The tool names a light-runtime child can have: the built-ins, the framework
 * meta-tools, the always-included tools, and the parent tools proxied into it
 * (its MCP tools, plus the parent's own tools it permits; see
 * sub-agent-inherited-tools.ts).
 */
export const subAgentToolUniverse = (
  proxiedNames: Iterable<string> = [],
): ReadonlySet<string> =>
  new Set<string>([...BUILTIN_TOOL_NAMES, ...META_TOOLS, ...ALWAYS_INCLUDE_TOOLS, ...proxiedNames]);

/**
 * Resolve each requested name against `available`: verbatim or the one
 * separator / case variant (`resolveToolName`), else an MCP server prefix
 * (`<server>` or `<server>/*`), else a toolset alias expanded like `builtins`,
 * else unresolved. Pure.
 */
export const resolveSubAgentToolNames = (
  requested: readonly string[],
  available: ReadonlySet<string>,
): SubAgentToolResolution => {
  const tools = new Set<string>();
  const explicit = new Set<string>();
  const prefixExpanded = new Set<string>();
  const corrected: Array<{ from: string; to: string }> = [];
  const unresolved: string[] = [];
  const mcpByServer = groupMcpToolsByServer(available);

  for (const raw of requested) {
    const name = raw.trim();
    if (name.length === 0) continue;
    const hit = resolveToolName(name, available);
    if (hit !== undefined) {
      tools.add(hit);
      explicit.add(hit);
      if (hit !== name) corrected.push({ from: name, to: hit });
      continue;
    }
    const mcpExpanded = matchMcpServerPrefix(name, mcpByServer);
    if (mcpExpanded !== undefined && mcpExpanded.length > 0) {
      for (const n of mcpExpanded) {
        tools.add(n);
        prefixExpanded.add(n);
      }
      continue;
    }
    const expanded = [...resolveBuiltinSelection([name]).names].filter((n) => available.has(n));
    if (expanded.length > 0 && !(expanded.length === 1 && expanded[0] === name)) {
      for (const n of expanded) {
        tools.add(n);
        explicit.add(n);
      }
      continue;
    }
    unresolved.push(name);
  }
  const expandedOnly = [...prefixExpanded].filter((n) => !explicit.has(n));
  return {
    tools: [...tools],
    corrected,
    unresolved,
    ...(expandedOnly.length > 0 ? { expandedFromPrefix: expandedOnly } : {}),
  };
};

/**
 * The line appended to the parent's tool result when some names were dropped
 * or corrected, so the parent sees what the child really got. `undefined` when
 * every name resolved verbatim.
 */
export const subAgentToolNameNote = (r: SubAgentToolResolution): string | undefined => {
  const parts: string[] = [];
  if (r.corrected.length > 0) {
    parts.push(`Sub-agent tool names corrected: ${r.corrected.map((c) => `${c.from} -> ${c.to}`).join(", ")}.`);
  }
  if (r.unresolved.length > 0) {
    parts.push(
      `Sub-agent tools dropped (unknown, or matching more than one tool): ${r.unresolved.join(", ")}.`,
    );
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
};

/**
 * Append the resolution note (if any) to a sub-agent result's summary, on
 * success and failure alike: a dropped name matters most when the child failed.
 */
export const withSubAgentToolNote = (
  result: SubAgentResult,
  r: SubAgentToolResolution | undefined,
): SubAgentResult => {
  const note = r === undefined ? undefined : subAgentToolNameNote(r);
  return note === undefined ? result : { ...result, summary: `${result.summary}\n[${note}]` };
};

const tokenizeToolName = (name: string): readonly string[] =>
  name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);

const closestAvailableTools = (
  unresolved: readonly string[],
  listed: readonly string[],
  limit = 3,
): readonly string[] => {
  const queryTokens = new Set(unresolved.flatMap(tokenizeToolName));
  const normQueries = unresolved.map(normalizeSegment);
  if (queryTokens.size === 0 && normQueries.length === 0) return [];

  const scored: Array<{ readonly name: string; readonly score: number }> = [];
  for (const candidate of listed) {
    const candTokens = tokenizeToolName(candidate);
    const normCand = normalizeSegment(candidate);
    let score = 0;
    for (const qt of queryTokens) {
      for (const ct of candTokens) {
        if (ct === qt) score += 3;
        else if (ct.includes(qt) || qt.includes(ct)) score += 1;
      }
    }
    for (const nq of normQueries) {
      if (nq.length >= 3 && (normCand.includes(nq) || nq.includes(normCand))) score += 2;
    }
    if (score > 0) scored.push({ name: candidate, score });
  }
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return scored.slice(0, limit).map((s) => s.name);
};

const formatBoundedList = (items: readonly string[], maxChars: number): string => {
  const out: string[] = [];
  let used = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const remaining = items.length - i - 1;
    const reserve = remaining > 0 ? ` (+${remaining} more)`.length : 0;
    const sep = out.length > 0 ? 2 : 0;
    if (used + sep + item.length + reserve > maxChars) {
      const left = items.length - out.length;
      return out.length > 0 ? `${out.join(", ")} (+${left} more)` : `${left} items`;
    }
    out.push(item);
    used += sep + item.length;
  }
  return out.join(", ");
};

/**
 * The spawn result when tools were requested and none resolved: the child is
 * not started (it would run with an empty toolbox and could only fail). Emits a
 * concise, bounded summary (<= 350 chars): small lists show every available
 * non-meta tool; larger catalogs show count, closest matches, and MCP server
 * prefixes rather than dumping every tool.
 */
export const unresolvedSubAgentToolsResult = (
  subAgentName: string,
  r: SubAgentToolResolution,
  available: ReadonlySet<string>,
): SubAgentResult => {
  const meta: ReadonlySet<string> = new Set<string>(META_TOOLS);
  const listed = [...available].filter((n) => !meta.has(n)).sort();
  const missing = formatBoundedList(r.unresolved, 80);
  const head = `Sub-agent not started: none of the requested tools exist (${missing}).`;

  const flatCandidate = `${head} Available (${listed.length}): ${listed.join(", ")}.`;
  let summary: string;
  if (listed.length <= 12 && flatCandidate.length <= MAX_UNRESOLVED_SUMMARY_CHARS) {
    summary = flatCandidate;
  } else {
    const parts: string[] = [head, `${listed.length} tools available.`];
    const closest = closestAvailableTools(r.unresolved, listed, 3);
    if (closest.length > 0) {
      const room = MAX_UNRESOLVED_SUMMARY_CHARS - parts.join(" ").length - 12;
      if (room > 20) parts.push(`Closest: ${formatBoundedList(closest, Math.min(room, 110))}.`);
    }
    const mcpServers = [...groupMcpToolsByServer(new Set(listed)).keys()].sort();
    if (mcpServers.length > 0) {
      const prefixLabel = "MCP servers (use name or name/*): ";
      const room = MAX_UNRESOLVED_SUMMARY_CHARS - parts.join(" ").length - prefixLabel.length - 3;
      if (room > 15) {
        parts.push(`${prefixLabel}${formatBoundedList(mcpServers, room)}.`);
      }
    } else if (closest.length === 0 && listed.length > 0) {
      const label = "Available: ";
      const room = MAX_UNRESOLVED_SUMMARY_CHARS - parts.join(" ").length - label.length - 3;
      if (room > 15) parts.push(`${label}${formatBoundedList(listed, room)}.`);
    }
    summary = parts.join(" ");
    if (summary.length > MAX_UNRESOLVED_SUMMARY_CHARS) {
      summary = `${summary.slice(0, MAX_UNRESOLVED_SUMMARY_CHARS - 1)}…`;
    }
  }

  return {
    subAgentName,
    success: false,
    summary,
    tokensUsed: 0,
    stepsCompleted: 0,
    completionStatus: "failed",
  };
};

/**
 * Format a bounded list of valid delegatable parent tool names for an upfront
 * tool-subset refusal, so the parent model can immediately retry with valid
 * tools without guessing. Pure.
 */
export const formatValidDelegatableTools = (
  validDelegatable: ReadonlySet<string>,
  invalidTools: readonly string[] = [],
  maxChars = 220,
): string => {
  const meta: ReadonlySet<string> = new Set<string>(META_TOOLS);
  const listed = [...validDelegatable].filter((n) => !meta.has(n)).sort();
  if (listed.length === 0) return "Valid delegatable tools: (none).";
  const flat = `Valid delegatable tools (${listed.length}): ${listed.join(", ")}.`;
  if (listed.length <= 12 && flat.length <= maxChars) return flat;
  const parts: string[] = [`Valid delegatable tools (${listed.length}):`];
  const closest = closestAvailableTools(invalidTools, listed, 3);
  if (closest.length > 0) parts.push(`closest: ${formatBoundedList(closest, 90)};`);
  const mcpServers = [...groupMcpToolsByServer(new Set(listed)).keys()].sort();
  if (mcpServers.length > 0) {
    parts.push(`MCP servers: ${formatBoundedList(mcpServers, 80)}.`);
  } else {
    parts.push(`${formatBoundedList(listed, Math.max(40, maxChars - parts.join(" ").length - 2))}.`);
  }
  const joined = parts.join(" ");
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`;
};

/**
 * Upfront fail-fast refusal when an explicit `tools` subset contains unknown or
 * disallowed tool names outside the parent's monotonic delegatable tool set.
 */
export const invalidSubAgentToolsResult = (
  subAgentName: string,
  invalidTools: readonly string[],
  validDelegatable: ReadonlySet<string>,
  reasonNote?: string,
): SubAgentResult => {
  const uniqueInvalid = [...new Set(invalidTools)];
  const invalidList = formatBoundedList(uniqueInvalid, 100);
  const validList = formatValidDelegatableTools(validDelegatable, uniqueInvalid);
  const head = `Sub-agent not started: requested tool subset includes unknown or disallowed tool(s) (${invalidList}).`;
  const summary = [head, reasonNote, validList].filter((p) => p !== undefined && p.length > 0).join(" ");
  return {
    subAgentName,
    success: false,
    summary,
    tokensUsed: 0,
    stepsCompleted: 0,
    completionStatus: "failed",
  };
};

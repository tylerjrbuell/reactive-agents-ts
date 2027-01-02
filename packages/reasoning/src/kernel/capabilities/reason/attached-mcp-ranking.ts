/**
 * attached-mcp-ranking.ts — Deterministic Turn-0 ranking, balanced multi-server
 * interleaving, and cross-turn stability for attached MCP tool surfaces.
 */
import type { ToolSchema } from "../attend/tool-formatting.js";
import { classifyToolProvenance } from "./wire-facts.js";
import { ATTACHED_TOOL_TOKENS, type AttachedTools } from "./tool-schema-allocator.js";

declare module "../../state/kernel-state.js" {
  interface KernelMeta {
    /** Attached MCP tool names admitted on Turn 0, kept in stable order across turns. */
    readonly attachedMcpSlice?: readonly string[];
  }
}

const DISCOVERY_ENTRY_RE = /^(?:list|search|find|query|fetch)(?:[-_]|$)|(?:^|[-_])(?:search|list)$/;

const DESTRUCTIVE_OR_ADMIN_VERBS = new Set([
  "restore",
  "delete",
  "remove",
  "archive",
  "trash",
  "purge",
  "revoke",
  "drop",
  "destroy",
]);

/** Strip `<server>/` and optional redundant `<server>[-_]` prefix from an MCP tool name. */
function normalizedMcpSlug(name: string): string | undefined {
  const server = mcpServerOf(name);
  if (server === undefined) return undefined;
  let local = name.slice(server.length + 1).toLowerCase();
  const serverLower = server.toLowerCase();
  if (local.startsWith(`${serverLower}-`) || local.startsWith(`${serverLower}_`)) {
    local = local.slice(serverLower.length + 1);
  }
  return local;
}

/**
 * True when an MCP tool leads with a destructive/maintenance verb (`restore`,
 * `delete`, `archive`, …) that does not appear in the task text.
 */
function hasUnrequestedDestructiveVerb(name: string, taskText?: string): boolean {
  const slug = normalizedMcpSlug(name);
  if (slug === undefined) return false;
  const lead = slug.split(/[-_]/)[0] ?? "";
  if (!DESTRUCTIVE_OR_ADMIN_VERBS.has(lead)) return false;
  if (!taskText) return true;
  return !new RegExp(`\\b${lead}`, "i").test(taskText);
}

/** Extract the MCP server namespace prefix from a `server/tool` name. */
export function mcpServerOf(name: string): string | undefined {
  const slash = name.indexOf("/");
  return slash > 0 ? name.slice(0, slash) : undefined;
}

/**
 * True when a namespaced MCP tool is a discovery-entry tool (`list_*`, `search*`,
 * `find*`, `query*`, `fetch*`) after stripping an optional leading `<server>[-_]` prefix.
 */
export function isDiscoveryEntryMcpTool(name: string): boolean {
  const local = normalizedMcpSlug(name);
  return local !== undefined && DISCOVERY_ENTRY_RE.test(local);
}

/** Interleave tools round-robin across MCP servers, preserving within-server order. */
function interleaveByServer(
  tools: readonly ToolSchema[],
  serverOrder?: readonly string[],
): readonly ToolSchema[] {
  if (tools.length <= 1) return tools;
  const buckets = new Map<string, ToolSchema[]>();
  const order: string[] = [];
  for (const s of serverOrder ?? []) {
    if (!buckets.has(s)) {
      buckets.set(s, []);
      order.push(s);
    }
  }
  for (const ts of tools) {
    const key = mcpServerOf(ts.name) ?? "";
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = [];
      buckets.set(key, bucket);
      order.push(key);
    }
    bucket.push(ts);
  }
  const out: ToolSchema[] = [];
  let remaining = tools.length;
  while (remaining > 0) {
    let progressed = false;
    for (const key of order) {
      const bucket = buckets.get(key);
      if (bucket !== undefined && bucket.length > 0) {
        out.push(bucket.shift()!);
        remaining--;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return out;
}

/**
 * Refine the allocator's relevance ranking for attached MCP tools:
 * - On Turn 1+ with `priorSlice`: keep Turn 0's admitted attached slice in its
 *   exact order at the front so the selected slice stays stable across turns.
 * - On Turn 0: interleave task-relevant tools and discovery-entry tools
 *   (`list_*`, `search*`, `find*`, `query*`, `fetch*`) across attached servers,
 *   and place affordable relevant/discovery tools ahead of a single oversized
 *   schema that would otherwise starve Turn 0 down to 1 tool.
 */
export function rankAttachedMcpTools(opts: {
  readonly domain: readonly ToolSchema[];
  readonly baseRanked: readonly ToolSchema[];
  readonly taskText?: string;
  readonly attached?: AttachedTools;
  readonly priorSlice?: readonly string[];
  readonly budget?: number;
  readonly compactCost?: (ts: ToolSchema) => number;
}): readonly string[] {
  const { domain, baseRanked, taskText, attached, priorSlice, budget, compactCost } = opts;
  const loadedSet = attached?.loaded ?? new Set<string>();
  const attachedSet =
    attached !== undefined
      ? attached.attached
      : new Set(
          domain
            .filter((ts) => classifyToolProvenance(ts.name, ts.scope) === "mcp" && !loadedSet.has(ts.name))
            .map((ts) => ts.name),
        );
  if (attachedSet.size === 0) {
    return baseRanked.map((ts) => ts.name);
  }

  // Real budget available for attached MCP tools: either the remaining total budget
  // after non-MCP agent tools, or the attached slice floor (whichever is larger).
  let availableAttachedBudget: number | undefined;
  if (budget !== undefined && budget > 0 && compactCost !== undefined) {
    const share = Math.min(ATTACHED_TOOL_TOKENS, budget);
    const nonMcpSpend = domain
      .filter((ts) => !attachedSet.has(ts.name) && !loadedSet.has(ts.name))
      .reduce((n, ts) => n + compactCost(ts), 0);
    availableAttachedBudget = Math.max(share, budget - nonMcpSpend);
  }

  const byName = new Map(domain.map((ts) => [ts.name, ts]));

  // Cross-turn stability: preserve Turn-0's admitted attached slice order first.
  if (priorSlice !== undefined && priorSlice.length > 0) {
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (name: string): void => {
      if (!seen.has(name) && byName.has(name)) {
        seen.add(name);
        out.push(name);
      }
    };
    // Loaded / non-attached ranked tools stay ahead of attached tools.
    for (const ts of baseRanked) {
      if (!attachedSet.has(ts.name)) push(ts.name);
    }
    for (const name of priorSlice) {
      if (attachedSet.has(name)) push(name);
    }
    for (const ts of baseRanked) {
      if (!hasUnrequestedDestructiveVerb(ts.name, taskText)) push(ts.name);
    }
    for (const ts of domain) {
      if (attachedSet.has(ts.name) && isDiscoveryEntryMcpTool(ts.name)) push(ts.name);
    }
    return out;
  }

  const nonAttachedRanked = baseRanked.filter((ts) => !attachedSet.has(ts.name));
  const attachedRanked = baseRanked.filter((ts) => attachedSet.has(ts.name));
  const baseNames = new Set(baseRanked.map((ts) => ts.name));
  const attachedDiscovery = domain.filter(
    (ts) => attachedSet.has(ts.name) && !baseNames.has(ts.name) && isDiscoveryEntryMcpTool(ts.name),
  );

  // Preserve exact legacy order when there are no discovery-entry additions and <=1 attached hit.
  if (attachedDiscovery.length === 0 && attachedRanked.length <= 1) {
    return baseRanked.map((ts) => ts.name);
  }

  const cleanAttachedRanked = attachedRanked.filter((ts) => !hasUnrequestedDestructiveVerb(ts.name, taskText));
  const demotedAttachedRanked = attachedRanked.filter((ts) => hasUnrequestedDestructiveVerb(ts.name, taskText));

  // Tier 1: task-relevant non-destructive attached tools interleaved across servers.
  const tier1 = interleaveByServer(cleanAttachedRanked);
  const tier1ServerCounts = new Map<string, number>();
  for (const ts of tier1) {
    const s = mcpServerOf(ts.name) ?? "";
    tier1ServerCounts.set(s, (tier1ServerCounts.get(s) ?? 0) + 1);
  }
  // Tier 2: discovery-entry tools, favoring attached servers underrepresented in Tier 1.
  const discoveryServers = [
    ...new Set(attachedDiscovery.map((ts) => mcpServerOf(ts.name) ?? "")),
  ].sort((a, b) => (tier1ServerCounts.get(a) ?? 0) - (tier1ServerCounts.get(b) ?? 0));
  const tier2 = interleaveByServer(attachedDiscovery, discoveryServers);

  // Demoted unrequested destructive tools stay out of the ranked tier so they
  // never displace discovery-entry or task-relevant tools.
  let orderedAttached = [...tier1, ...tier2];
  if (orderedAttached.length === 0 && demotedAttachedRanked.length > 0) {
    orderedAttached = [...interleaveByServer(demotedAttachedRanked)];
  }

  // Multi-server Turn-0 balance & oversized-schema guard: only reorder when
  // multiple attached servers exist OR when the top tool itself would leave
  // <2 tools fitting in the real available budget.
  const distinctServers = new Set(orderedAttached.map((ts) => mcpServerOf(ts.name) ?? ""));
  if (
    availableAttachedBudget !== undefined &&
    availableAttachedBudget > 0 &&
    compactCost !== undefined &&
    orderedAttached.length >= 2 &&
    distinctServers.size >= 2
  ) {
    const fitting: ToolSchema[] = [];
    const pickedNames = new Set<string>();
    const coveredServers = new Set<string>();
    let spent = 0;

    // Pass 1: admit one affordable relevant/discovery tool per attached server first.
    for (const ts of orderedAttached) {
      const server = mcpServerOf(ts.name) ?? "";
      if (coveredServers.has(server)) continue;
      const cost = compactCost(ts);
      if (spent + cost <= availableAttachedBudget) {
        fitting.push(ts);
        pickedNames.add(ts.name);
        coveredServers.add(server);
        spent += cost;
      }
    }
    // Pass 2: admit additional affordable relevant/discovery tools in priority order.
    const deferred: ToolSchema[] = [];
    for (const ts of orderedAttached) {
      if (pickedNames.has(ts.name)) continue;
      const cost = compactCost(ts);
      if (spent + cost <= availableAttachedBudget) {
        fitting.push(ts);
        pickedNames.add(ts.name);
        spent += cost;
      } else {
        deferred.push(ts);
      }
    }
    if (fitting.length > 0 && deferred.length > 0) {
      orderedAttached = [...fitting, ...deferred];
    }
  }

  return [...nonAttachedRanked, ...orderedAttached].map((ts) => ts.name);
}

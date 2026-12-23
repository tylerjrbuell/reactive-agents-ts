import { Effect, Ref } from "effect";
import type { ToolDefinition } from "../types.js";
import { ToolExecutionError } from "../errors.js";
import { currentDiscoveredToolsStore, resolveStore } from "./run-tool-stores.js";
import { recallTool } from "./recall.js";
import { findTool } from "./find.js";
import { briefTool } from "./brief.js";
import { pulseTool } from "./pulse.js";
import { todoTool } from "./todo.js";
import { checkpointTool } from "./checkpoint.js";
import { relateTool } from "./relate.js";
import { expandServerGlobs } from "./discover-tools-glob.js";

/**
 * Minimal tool descriptor needed by the discovery listing. Lets the kernel
 * pass already-resolved schemas straight through without rebuilding to a
 * full ToolDefinition.
 */
export interface DiscoverableTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: readonly {
    readonly name: string;
    readonly type: string;
    readonly required?: boolean;
  }[];
}

/**
 * Descriptor for an unloaded lazy MCP server that can be loaded on demand.
 * Additive seam for hosts (such as Cortex) to surface unloaded servers when
 * discover-tools misses or sees a server prefix.
 */
export interface AvailableLazyServer {
  readonly name: string;
  readonly toolCount?: number;
  readonly loadToolName?: string;
  /** Parameter name expected by `loadToolName` (default `"name"`). Hosts such as Cortex pass `"server"`. */
  readonly loadToolParam?: string;
  /**
   * Optional hydration status: `"unloaded"` (default), `"pending"` (requested
   * but not mounted in the live catalog yet), or `"failed"` (mid-run connect failed).
   */
  readonly status?: "unloaded" | "pending" | "failed";
  /** Optional concise error detail when `status === "failed"`. */
  readonly error?: string;
}

/**
 * Per-run state for discover-tools.
 *
 * The curator gates which tool schemas reach the model each iteration. When
 * the user registers many tools, only required + relevant + already-used +
 * discovered ones are shown — the rest are findable via this tool.
 *
 * `discoveredRef` accumulates names the model has surfaced via `discover-tools`
 * so they become visible in the next iteration's schema list. The curator
 * reads `discoveredRef` to decide what to expose.
 */
export interface DiscoverToolsState {
  /** Returns the full registered tool catalog (descriptors only). */
  readonly getAllToolDefinitions: () => readonly DiscoverableTool[];
  /**
   * Optional live Effect catalog reader (e.g. merges dynamically registered
   * MCP tools from ToolService). When present, takes precedence over
   * `getAllToolDefinitions`.
   */
  readonly getDynamicToolDefinitions?: () => Effect.Effect<readonly DiscoverableTool[], never>;
  /**
   * Set of tool names the model has discovered. Curator reads this. Omit to
   * resolve the CURRENT run's set from `runToolStoresSlot` at each invocation
   * (run isolation then comes from the run scope).
   */
  readonly discoveredRef?: Ref.Ref<Set<string>>;
  /**
   * Number of tools registered in the ToolService but NOT in this run's
   * permitted catalog (e.g. built-ins left out by an opt-in `builtins` list).
   * Optional: when omitted, discover-tools cannot see the registry and its
   * empty-catalog answer says only what it can see. When provided, the answer
   * distinguishes "registered but not enabled" from "nothing registered".
   */
  readonly getUnlistedToolCount?: () => number;
  /**
   * Tool names the kernel's task-relevance scorer ranked as needed for the
   * run's task, drawn from the run's permitted catalog (best first).
   * discover-tools never scores the task itself: one scorer, owned by the
   * kernel. When provided, a query answer with confident matches also lists
   * up to 4 of these that the query did not match, and marks them discovered
   * so they are callable next response. Omit for query-only answers.
   */
  readonly getTaskRelevantTools?: () => readonly string[];
  /**
   * Most tools one call marks discovered. A discovered tool is pinned with
   * its full schema from the next iteration on, outside the tool schema
   * budget, so this bounds what one call can add to the tools array. Default
   * {@link DEFAULT_DISCLOSURE_CAP}.
   */
  readonly maxDisclosed?: number;
  /**
   * The run's tool schema budget in tokens (`.withTools({ schemaBudget })`).
   * When set, one call marks discovered only the ranked tools whose estimated
   * schemas fit it, best first, stopping at the first that does not fit (at
   * least one). Estimate: serialized descriptor length / 4.
   */
  readonly schemaBudget?: number;
  /**
   * Optional provider of unloaded lazy MCP servers. When a query misses (or
   * matches a server prefix such as `notion/*` or `airbnb`), discover-tools
   * appends a hint telling the model which server to load and how.
   */
  readonly availableLazyServers?: () => ReadonlyArray<AvailableLazyServer>;
}

/** Maximum task-relevant tools appended to a query answer. */
const TASK_RELEVANT_APPENDIX_CAP = 4;

/**
 * File/code tools suppressed from the task-relevant appendix when a query
 * already has confident matches for non-code tools (e.g. "Find the price of
 * xrp." matching `crypto-price` should not pull in `grep` just because the
 * task contains the word "find").
 */
const FILE_CODE_TOOLS = new Set([
  "grep",
  "file-read",
  "file-write",
  "file-edit",
  "list-directory",
  "code-execute",
  "shell-execute",
]);

/**
 * Default cap on tools one discover-tools call marks discovered.
 * Tightened from 8 to 5 (Item 141) to curb per-call schema bloat while still
 * allowing explicit `maxDisclosed` / `limit` overrides up to
 * {@link MAX_DISCLOSURE_CAP}.
 */
export const DEFAULT_DISCLOSURE_CAP = 5;

/** Hard ceiling for caller-supplied `args.limit` overrides. */
const MAX_DISCLOSURE_CAP = 12;

/**
 * Catalog size above which empty-query and weak-hit exhaustion responses group
 * tools by namespace/prefix instead of listing every tool name flat.
 * Item 141: a 142-tool flat index dumped 18,850 chars (~4,712 tokens).
 */
export const COMPACT_GROUP_THRESHOLD = 50;

/** Flat-index character budget above which output switches to grouped mode. */
const COMPACT_INDEX_CHAR_BUDGET = 4_000;

/** Maximum sample tool names shown per namespace group. */
const GROUP_SAMPLE_CAP = 5;

/** Maximum namespace group lines rendered in a compact grouped summary. */
const MAX_GROUP_LINES = 20;

/** Hard character cap for the grouped summary body. */
const MAX_GROUP_CHARS = 2_400;

/**
 * Harness meta tools discover-tools knows by name. The kernel's catalog
 * carries the ones offered this run, so they rank like any catalog tool. One
 * missing from the catalog is not offered: a query that names it (`recall`)
 * used to score no match and dump the whole catalog; now it gets a direct
 * "not offered, cannot be called" answer.
 */
const HARNESS_META_TOOLS: readonly DiscoverableTool[] = [
  recallTool,
  findTool,
  briefTool,
  pulseTool,
  todoTool,
  checkpointTool,
  relateTool,
];

/**
 * Task-relevant tools to append after the query matches: permitted catalog
 * members only, not already matched, deduplicated, order kept, capped.
 */
function taskRelevantAppendix(
  state: DiscoverToolsState,
  all: readonly DiscoverableTool[],
  matches: readonly DiscoverableTool[],
): readonly DiscoverableTool[] {
  const names = state.getTaskRelevantTools?.() ?? [];
  if (names.length === 0) return [];
  const suppressFileCode =
    matches.length > 0 && !matches.some((t) => FILE_CODE_TOOLS.has(t.name));
  const byName = new Map(all.map((t) => [t.name, t] as const));
  const taken = new Set(matches.map((t) => t.name));
  const out: DiscoverableTool[] = [];
  for (const name of names) {
    if (out.length >= TASK_RELEVANT_APPENDIX_CAP) break;
    if (suppressFileCode && FILE_CODE_TOOLS.has(name)) continue;
    const tool = byName.get(name);
    if (tool === undefined || taken.has(name)) continue;
    taken.add(name);
    out.push(tool);
  }
  return out;
}

/**
 * Answer for an empty permitted catalog. The catalog is the run's permitted
 * surface, not the registry, so "nothing here" never implies "nothing
 * registered" unless the caller says the unlisted count is 0 (surface-hiding
 * spike 2026-11-06: 12 built-ins registered, answer was "No tools registered.").
 */
function emptyCatalogAnswer(unlisted: number | undefined): string {
  if (unlisted === 0) return "No tools are registered.";
  const lead = "No tools are available to you in this run.";
  if (unlisted === undefined) {
    return `${lead} Registered tools that are not enabled for this run are not listed here.`;
  }
  const noun = unlisted === 1 ? "registered tool is" : "registered tools are";
  return `${lead} ${unlisted} ${noun} not enabled for this run, so they are not listed and cannot be called.`;
}

/**
 * Skills are not tools; say only that. This tool cannot see whether a skill
 * catalog exists, so it must not point at a "## Skills" prompt section that
 * is absent when no skills are configured (truthfulness audit 2026-11-06).
 */
const TOOLS_ONLY_NOTE = "(Tools only. Skills are not listed here.)";

export const discoverToolsTool: ToolDefinition = {
  name: "discover-tools",
  description:
    "List callable TOOLS (functions with parameters you invoke). Use when the tool you need isn't in your current visible list. " +
    "It lists tools only, not skills. " +
    "Pass `query` to filter by intent (e.g. 'read file', 'search web', 'run code') — returns the top matches. " +
    "Pass `names` (array of tool names) to load specific schemas by exact or normalized name. " +
    "Omit both to see every available tool by name (compact index only, no schemas loaded). " +
    "Tools you discover become callable in your next response.",
  parameters: [
    {
      name: "query",
      type: "string",
      description:
        "Short description of what you want to do, or exact tool name(s) to load. Omit to list all available tools.",
      required: false,
    },
    {
      name: "names",
      type: "array",
      description:
        "Exact or normalized tool names to load schemas for (e.g. ['server/do-thing']).",
      required: false,
      items: { type: "string" },
    },
  ],
  returnType: "string",
  riskLevel: "low",
  timeoutMs: 2_000,
  requiresApproval: false,
  mutatesExternalState: false,
  source: "builtin",
  category: "data",
};

/**
 * Build the handler. Captures `state` so the per-run discoveredRef and tool
 * catalog are reachable from the pure (Record<string,unknown>) → Effect handler
 * signature the tool service expects.
 */
export const makeDiscoverToolsHandler =
  (state: DiscoverToolsState) =>
  (args: Record<string, unknown>): Effect.Effect<unknown, ToolExecutionError> =>
    Effect.gen(function* () {
      const query =
        typeof args.query === "string" ? args.query.trim() : undefined;
      const requestedNames = parseRequestedNames(args.names);
      const requestedLimit =
        typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0
          ? Math.floor(args.limit)
          : undefined;

      const all = state.getDynamicToolDefinitions
        ? yield* state.getDynamicToolDefinitions()
        : state.getAllToolDefinitions();
      if (all.length === 0) {
        const empty = emptyCatalogAnswer(state.getUnlistedToolCount?.());
        const hints = yield* lazyServerHintsWithAutoDisclose(
          state,
          query ? [...requestedNames, query] : requestedNames,
          all,
        );
        return hints.lines.length > 0 ? [empty, ...hints.lines].join("\n") : empty;
      }

      // ── Explicit `names` array: normalized exact lookup only. ──
      if (requestedNames.length > 0) {
        const { matched, unmatched } = resolveByNames(all, requestedNames);
        if (matched.length === 0) {
          const hints = yield* lazyServerHintsWithAutoDisclose(state, unmatched, all, [], true);
          return [
            `No tools matched the requested name(s): ${unmatched.join(", ")}.`,
            TOOLS_ONLY_NOTE,
            ...hints.lines,
            `Call discover-tools with no arguments to see every available tool by name, or with a sharper keyword as query.`,
          ].join("\n");
        }
        const exactSet = new Set(matched.map((t) => t.name));
        const result = yield* disclose(state, all, matched, exactSet, requestedLimit);
        const lines = [
          ...alreadyDiscoveredNotice(matched, result.alreadyLoaded),
          `Top ${matched.length} TOOLS matching requested name(s) (callable functions — invoke by name with arguments):`,
          TOOLS_ONLY_NOTE,
          ...catalogLines(matched, result.loaded, result.alreadyLoaded),
          ...loadHint(matched, result.loaded, result.deferred.length),
          ...budgetNote(result),
        ];
        if (unmatched.length > 0) {
          const hints = yield* lazyServerHintsWithAutoDisclose(state, unmatched, all);
          lines.push(`Not found: ${unmatched.join(", ")}.`, ...hints.lines);
        }
        return lines.join("\n");
      }

      // ── No query: compact name-only catalog index (zero schemas disclosed). ──
      if (!query || query.length === 0) {
        const loaded: ReadonlySet<string> = new Set();
        if (shouldGroupCatalog(all)) {
          return [
            `${all.length} TOOLS available (grouped compact index — no schemas loaded):`,
            TOOLS_ONLY_NOTE,
            ...groupedCatalogLines(all),
            groupedLoadHint(),
          ].join("\n");
        }
        return [
          `${all.length} TOOLS available (callable functions — invoke by name with arguments):`,
          TOOLS_ONLY_NOTE,
          ...catalogLines(all, loaded),
          ...loadHint(all, loaded),
        ].join("\n");
      }

      // ── Multi-name space/comma-separated tool-like query: normalized lookup first. ──
      const tokens = queryTokens(query);
      if (tokens.length >= 2 && tokens.every((t) => /[/_-]/.test(t))) {
        const { matched, unmatched } = resolveByNames(all, tokens);
        if (matched.length > 0) {
          const exactSet = new Set(matched.map((t) => t.name));
          const result = yield* disclose(state, all, matched, exactSet, requestedLimit);
          const lines = [
            ...alreadyDiscoveredNotice(matched, result.alreadyLoaded),
            `Top ${matched.length} TOOLS matching "${query}" (callable functions — invoke by name with arguments):`,
            TOOLS_ONLY_NOTE,
            ...catalogLines(matched, result.loaded, result.alreadyLoaded),
            ...loadHint(matched, result.loaded, result.deferred.length),
            ...budgetNote(result),
          ];
          if (unmatched.length > 0) {
            const hints = yield* lazyServerHintsWithAutoDisclose(state, unmatched, all);
            lines.push(`Not found: ${unmatched.join(", ")}.`, ...hints.lines);
          }
          return lines.join("\n");
        }
      }

      // ── Query given: rank, then apply a relevance FLOOR. ──
      // ROOT FIX (2026-08-06): the scorer awards +1 per incidental token, so a
      // query like "read file" matched `file-write` (its name/description both
      // contain "file") and the handler reported it as a confident match —
      // "Top 1 tools matching 'read file' (now callable): file-write". A model
      // hunting a READ capability was told one existed when it did not, then
      // thrashed for iterations and (on capable models) shipped a fabricated
      // deliverable. Discovery must be HONEST: a single incidental common-token
      // hit is not a match. When nothing clears the floor, say so and list the
      // complete permitted set so the model stops assuming a hidden tool exists.
      const RELEVANCE_FLOOR = 2;
      const cap = disclosureCap(state, requestedLimit);
      const ranked = rankByQuery(all, query);
      const confident = ranked.filter((r) => r.score >= RELEVANCE_FLOOR).slice(0, cap);

      // The kernel catalog carries the meta tools offered this run, so a meta
      // tool outside it is NOT offered and cannot be called. A query naming
      // one (and matching no catalog tool) gets that answer instead of a
      // catalog dump. With a confident catalog match it is not mentioned.
      const catalogNames = new Set(all.map((t) => t.name));
      const metaMatches = confident.length > 0 ? [] : rankByQuery(
        HARNESS_META_TOOLS.filter((t) => !catalogNames.has(t.name)),
        query,
      ).filter((r) => r.score >= RELEVANCE_FLOOR).map((r) => r.tool);
      if (metaMatches.length > 0) {
        return [
          `Harness tools matching "${query}" that are not offered in this run (they cannot be called):`,
          ...metaMatches.map(formatToolLine),
          `No catalog tool matched "${query}". Call discover-tools with no query to list every catalog tool.`,
        ].join("\n");
      }

      if (confident.length === 0) {
        // Honest exhaustion with ZERO schema blast (FM1 P0, 5,101-trace audit;
        // grouped for large catalogs in Item 141): no domain tool is marked discovered,
        // except load_mcp_server when an unloaded lazy MCP server hint is emitted.
        const loaded: ReadonlySet<string> = new Set();
        const hints = yield* lazyServerHintsWithAutoDisclose(state, [query], all, [], true);
        const body = shouldGroupCatalog(all)
          ? [...groupedCatalogLines(all), groupedLoadHint()]
          : [...catalogLines(all, loaded), ...loadHint(all, loaded)];
        if (hints.hasPendingOrFailed) {
          return [
            `Your query "${query}" didn't closely keyword-match any currently mounted tool. ` +
              `Below are the currently mounted TOOLS; note the pending or failed lazy MCP server status.`,
            ...hints.lines,
            ...body,
            `Do not assume the pending/failed server's tools are available right now.`,
          ].join("\n");
        }
        return [
          `Your query "${query}" didn't closely keyword-match any tool by name or ` +
            `description. This is the COMPLETE set of TOOLS (callable functions) ` +
            `available to you — scan it below for the one you need before concluding ` +
            `nothing fits; a real match can still be here even without a keyword hit.`,
          ...hints.lines,
          ...body,
          `If, after checking, genuinely none of the above can do what you need, that ` +
            `capability is NOT available as a tool; do not assume a hidden tool exists ` +
            `beyond this list. Proceed with one ` +
            `of these, or if the task truly cannot be done, say so via final-answer.`,
        ].join("\n");
      }

      const matches = confident.map((r) => r.tool);
      const exact = exactlyNamed(all, query);
      const priorDiscovered = yield* Effect.flatMap(
        resolveStore(state.discoveredRef, currentDiscoveredToolsStore),
        Ref.get,
      );
      const allMatchesAlreadyDiscovered = matches.every((t) => priorDiscovered.has(t.name));
      // Item 141: when the caller named a specific tool, do not append
      // unrelated task-relevant tools.
      // Item 161: when all matched tools are already discovered, do not append
      // extra task-relevant tools on a rediscovery call.
      const hasExactMatch = matches.some((t) => exact.has(t.name));
      const appendix =
        hasExactMatch || allMatchesAlreadyDiscovered
          ? []
          : taskRelevantAppendix(state, all, matches);
      const result = yield* disclose(state, all, [...matches, ...appendix], exact, requestedLimit);
      const loadedAppendix = appendix.filter((t) => result.loaded.has(t.name));
      const hints = yield* lazyServerHintsWithAutoDisclose(state, [query], all, matches);
      const lines = [
        ...alreadyDiscoveredNotice(matches, result.alreadyLoaded),
        `Top ${matches.length} TOOLS matching "${query}" (callable functions — invoke by name with arguments):`,
        TOOLS_ONLY_NOTE,
        ...catalogLines(matches, result.loaded, result.alreadyLoaded),
        ...loadHint(matches, result.loaded, result.deferred.length),
        ...budgetNote(result),
        ...hints.lines,
      ];
      if (loadedAppendix.length > 0) {
        lines.push("Also needed for this task (now callable):", ...loadedAppendix.map(formatToolLine));
      }
      return lines.join("\n");
    });

function disclosureCap(state: DiscoverToolsState, requestedLimit?: number): number {
  const configured = state.maxDisclosed !== undefined
    ? Math.max(1, Math.floor(state.maxDisclosed))
    : DEFAULT_DISCLOSURE_CAP;
  if (requestedLimit === undefined) return configured;
  const ceiling = state.maxDisclosed !== undefined ? configured : MAX_DISCLOSURE_CAP;
  return Math.max(1, Math.min(requestedLimit, ceiling));
}

/** Estimated schema tokens of one descriptor: serialized length / 4. */
function estimateSchemaTokens(t: DiscoverableTool): number {
  return Math.ceil(JSON.stringify(t).length / 4);
}

interface DiscloseResult {
  readonly loaded: ReadonlySet<string>;
  readonly alreadyLoaded: ReadonlySet<string>;
  readonly deferred: readonly DiscoverableTool[];
  readonly usedTokens: number;
  readonly budget?: number;
}

/**
 * Mark the first candidates discovered, deduplicated, within the cap and the
 * cumulative schema budget across calls. Returns which tools are loaded and
 * which were deferred because the cumulative budget was exhausted.
 */
function disclose(
  state: DiscoverToolsState,
  all: readonly DiscoverableTool[],
  candidates: readonly DiscoverableTool[],
  exact: ReadonlySet<string> = new Set(),
  requestedLimit?: number,
): Effect.Effect<DiscloseResult> {
  return Effect.flatMap(resolveStore(state.discoveredRef, currentDiscoveredToolsStore), (ref) =>
    Effect.flatMap(Ref.get(ref), (alreadyDiscovered) => {
      const cap = disclosureCap(state, requestedLimit);
      const budget = state.schemaBudget !== undefined
        ? Math.max(0, Math.floor(state.schemaBudget))
        : undefined;
      const byName = new Map(all.map((t) => [t.name, t] as const));
      let cumulativeSpent = 0;
      for (const name of alreadyDiscovered) {
        const existing = byName.get(name);
        if (existing !== undefined) {
          cumulativeSpent += estimateSchemaTokens(existing);
        }
      }
      const hadPriorDisclosures = alreadyDiscovered.size > 0;
      const picked: DiscoverableTool[] = [];
      const deferred: DiscoverableTool[] = [];
      const loaded = new Set<string>();
      const alreadyLoaded = new Set<string>();
      const seen = new Set<string>();
      // Tools the query names exactly load first: the model asked for them by
      // name, so they get priority over ranked extras.
      const ordered = [
        ...candidates.filter((t) => exact.has(t.name)),
        ...candidates.filter((t) => !exact.has(t.name)),
      ];
      for (const t of ordered) {
        if (seen.has(t.name)) continue;
        seen.add(t.name);
        if (alreadyDiscovered.has(t.name)) {
          loaded.add(t.name);
          alreadyLoaded.add(t.name);
          continue;
        }
        if (picked.length >= cap) continue;
        const cost = estimateSchemaTokens(t);
        if (budget !== undefined) {
          const isExact = exact.has(t.name);
          const allowOverBudgetFirstExact = isExact && !hadPriorDisclosures;
          const allowOverBudgetSingleExact = isExact && exact.size === 1 && picked.length === 0;
          const allowAtLeastOneFirstCall = !hadPriorDisclosures && picked.length === 0;
          if (
            !allowOverBudgetFirstExact &&
            !allowOverBudgetSingleExact &&
            !allowAtLeastOneFirstCall &&
            cumulativeSpent + cost > budget
          ) {
            deferred.push(t);
            continue;
          }
        }
        cumulativeSpent += cost;
        picked.push(t);
        loaded.add(t.name);
      }
      const update = picked.length > 0
        ? Ref.update(ref, (set) => {
            const next = new Set(set);
            for (const t of picked) next.add(t.name);
            return next;
          })
        : Effect.void;
      return Effect.as(update, {
        loaded,
        alreadyLoaded,
        deferred,
        usedTokens: cumulativeSpent,
        ...(budget === undefined ? {} : { budget }),
      });
    }),
  );
}

/** Concise notice emitted when cumulative schemaBudget defers tool promotions. */
function budgetNote(result: DiscloseResult): readonly string[] {
  if (result.deferred.length === 0 || result.budget === undefined) return [];
  const remaining = Math.max(0, result.budget - result.usedTokens);
  return [
    `Schema budget reached (~${result.usedTokens}/${result.budget} tokens used, ~${remaining} remaining). ` +
      `${result.deferred.length} tool(s) deferred (not loaded): ${result.deferred.map((t) => t.name).join(", ")}. ` +
      `Proceed with already-loaded tools, or report the missing tool schema via final-answer.`,
  ];
}

/**
 * Wire form of a tool name: providers reject characters outside
 * `[a-zA-Z0-9_-]`, so the model sees `server/tool` as `server_tool`. Same rule
 * as the kernel's sanitizeToolName (tools cannot import reasoning).
 */
function wireName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** Lowercased query tokens, split on whitespace and commas. One splitter for naming and ranking. */
function queryTokens(query: string): readonly string[] {
  return query.toLowerCase().split(/[\s,]+/).filter((t) => t.length > 0);
}

/** Query pieces: whole query plus its tokens, lowercased. */
function queryPieces(query: string): readonly string[] {
  return [query.toLowerCase(), ...queryTokens(query)];
}

/** Collapse separator characters (`/`, `_`, `-`) into single `-`. */
function normalizeSep(raw: string): string {
  return raw.toLowerCase().trim().replace(/[/_-]+/g, "-").replace(/^-|-$/g, "");
}

/** Collapse a duplicated leading server prefix (`srv-srv-foo` -> `srv-foo`). */
function dedupLeadingPrefix(sepNorm: string): string {
  const parts = sepNorm.split("-");
  if (parts.length >= 3 && parts[0] === parts[1]) {
    return parts.slice(1).join("-");
  }
  return sepNorm;
}

/** Canonical and normalized lookup keys for a catalog tool name. */
function toolMatchKeys(name: string): ReadonlySet<string> {
  const lower = name.toLowerCase();
  const sep = normalizeSep(name);
  return new Set([lower, wireName(lower), sep, dedupLeadingPrefix(sep)]);
}

/** Canonical and normalized lookup keys for a user/model-supplied token. */
function tokenMatchKeys(token: string): readonly string[] {
  const lower = token.toLowerCase().trim();
  const sep = normalizeSep(token);
  return [lower, sep, dedupLeadingPrefix(sep)];
}

/** Extract non-empty string entries from optional `args.names`. */
function parseRequestedNames(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** Resolve requested tool names against the catalog using separator/prefix normalization. */
function resolveByNames(
  tools: readonly DiscoverableTool[],
  rawRequested: readonly string[],
): { readonly matched: readonly DiscoverableTool[]; readonly unmatched: readonly string[] } {
  const { requested, emptyGlobs } = expandServerGlobs(tools, rawRequested);
  const byKey = new Map<string, DiscoverableTool>();
  for (const t of tools) {
    for (const key of toolMatchKeys(t.name)) {
      if (!byKey.has(key)) byKey.set(key, t);
    }
  }
  const matched: DiscoverableTool[] = [];
  const seen = new Set<string>();
  const unmatched: string[] = [...emptyGlobs];
  for (const req of requested) {
    let found: DiscoverableTool | undefined;
    for (const key of tokenMatchKeys(req)) {
      found = byKey.get(key);
      if (found !== undefined) break;
    }
    if (found === undefined) {
      unmatched.push(req);
    } else if (!seen.has(found.name)) {
      seen.add(found.name);
      matched.push(found);
    }
  }
  return { matched, unmatched };
}

/** Names of catalog tools the query names exactly, by canonical, wire, or normalized name. */
function exactlyNamed(tools: readonly DiscoverableTool[], query: string): ReadonlySet<string> {
  const pieceKeys = new Set(queryPieces(query).flatMap(tokenMatchKeys));
  return new Set(
    tools
      .filter((t) => {
        for (const key of toolMatchKeys(t.name)) {
          if (pieceKeys.has(key)) return true;
        }
        return false;
      })
      .map((t) => t.name),
  );
}

/**
 * Imperative redirect emitted at the top of a response when requested names or
 * returned top matches were already discovered in an earlier call.
 */
function alreadyDiscoveredNotice(
  tools: readonly DiscoverableTool[],
  alreadyLoaded: ReadonlySet<string>,
): readonly string[] {
  const names = tools.filter((t) => alreadyLoaded.has(t.name)).map((t) => t.name);
  if (names.length === 0) return [];
  if (names.length === tools.length) {
    return [
      `ALREADY DISCOVERED & CALLABLE: ${names.join(", ")} — call them directly now. Do NOT call discover-tools again for these names.`,
    ];
  }
  return [
    `ALREADY DISCOVERED & CALLABLE: ${names.join(", ")} — call those directly now (do NOT call discover-tools again for them). Newly loaded tools are shown below.`,
  ];
}

/**
 * Hint lines for unloaded/pending/failed lazy MCP servers matching the query
 * or requested names, plus any `loadToolName`s to auto-disclose into `discoveredRef`.
 */
function lazyServerHints(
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
  for (const raw of inputs) {
    const lower = raw.toLowerCase().trim();
    if (!lower) continue;
    needles.add(lower);
    const slash = lower.indexOf("/");
    if (slash > 0) needles.add(lower.slice(0, slash));
    for (const tok of lower.split(/[\s,/_\-*]+/)) if (tok.length >= 2) needles.add(tok);
  }
  const lines: string[] = [], autoDisclose: string[] = [], seen = new Set<string>();
  let hasPendingOrFailed = false;
  for (const s of servers) {
    const key = s.name.toLowerCase().trim();
    if (!key || seen.has(key) || loadedPrefixes.has(key) || matchedPrefixes.has(key)) continue;
    const status = s.status ?? "unloaded";
    if (!needles.has(key) && !(includeAllPendingOrFailed && (status === "pending" || status === "failed"))) continue;
    seen.add(key);
    const countPart = s.toolCount !== undefined ? ` (${s.toolCount} tools)` : "";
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

function lazyServerHintsWithAutoDisclose(
  state: DiscoverToolsState,
  inputs: readonly string[],
  all: readonly DiscoverableTool[],
  matchedTools: readonly DiscoverableTool[] = [],
  includeAllPendingOrFailed = false,
): Effect.Effect<{ readonly lines: readonly string[]; readonly hasPendingOrFailed: boolean }, never> {
  return Effect.gen(function* () {
    const res = lazyServerHints(state, inputs, all, matchedTools, includeAllPendingOrFailed);
    if (res.autoDisclose.length === 0) return { lines: res.lines, hasPendingOrFailed: res.hasPendingOrFailed };
    const store = yield* resolveStore(state.discoveredRef, currentDiscoveredToolsStore);
    const newly: string[] = [];
    yield* Ref.update(store, (prev) => {
      const next = new Set(prev);
      for (const name of res.autoDisclose) if (!next.has(name)) { next.add(name); newly.push(name); }
      return next;
    });
    return {
      lines: newly.length > 0 ? [...res.lines, `(${newly.join(", ")} is now loaded and callable in your next response.)`] : res.lines,
      hasPendingOrFailed: res.hasPendingOrFailed,
    };
  });
}

/** A loaded tool with its parameters, any other as one index line with no schema. */
function catalogLines(
  tools: readonly DiscoverableTool[],
  loaded: ReadonlySet<string>,
  alreadyLoaded: ReadonlySet<string> = new Set(),
): readonly string[] {
  return tools.map((t) => {
    if (!loaded.has(t.name)) return indexLine(t);
    const line = formatToolLine(t);
    return alreadyLoaded.has(t.name) ? `${line} [already discovered]` : line;
  });
}

/** How to load an index-listed tool. Empty when every listed tool is loaded. */
function loadHint(
  tools: readonly DiscoverableTool[],
  loaded: ReadonlySet<string>,
  deferredCount = 0,
): readonly string[] {
  if (deferredCount > 0) return [];
  const indexed = tools.filter((t) => !loaded.has(t.name)).length;
  if (indexed === 0) return [];
  const lead = loaded.size > 0
    ? `Tools shown with parameters are loaded (callable in your next response). `
    : "";
  return [
    `${lead}${indexed} tool(s) shown as "- name: purpose" are listed by name only, not loaded. ` +
      `To load schemas, call discover-tools with names: ["tool-a", "tool-b"], ` +
      `with its exact name as the query (several names, space-separated, load several), or with a sharper keyword.`,
  ];
}

/** One index line: name and the first sentence of the description, no parameters. */
function indexLine(t: DiscoverableTool): string {
  return `- ${t.name}: ${firstSentence(t.description)}`;
}

/** Whether a catalog should render as a grouped namespace summary instead of flat lines. */
function shouldGroupCatalog(tools: readonly DiscoverableTool[]): boolean {
  if (tools.length > COMPACT_GROUP_THRESHOLD) return true;
  let flatLen = 0;
  for (const t of tools) {
    flatLen += t.name.length + firstSentence(t.description).length + 5;
    if (flatLen > COMPACT_INDEX_CHAR_BUDGET) return true;
  }
  return false;
}

/** Namespace/server prefix for grouping a large catalog compactly. */
function namespaceOf(name: string, prefixCounts: ReadonlyMap<string, number>): string {
  const slash = name.indexOf("/");
  if (slash > 0) return name.slice(0, slash);
  const dash = name.search(/[-_]/);
  if (dash > 0) {
    const prefix = name.slice(0, dash);
    if ((prefixCounts.get(prefix) ?? 0) >= 2) return prefix;
  }
  return "other";
}

/** Group a large tool catalog by namespace/prefix with bounded sample names. */
function groupedCatalogLines(tools: readonly DiscoverableTool[]): readonly string[] {
  const prefixCounts = new Map<string, number>();
  for (const t of tools) {
    if (t.name.includes("/")) continue;
    const dash = t.name.search(/[-_]/);
    if (dash > 0) {
      const prefix = t.name.slice(0, dash);
      prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
    }
  }
  const groups = new Map<string, string[]>();
  for (const t of tools) {
    const ns = namespaceOf(t.name, prefixCounts);
    const list = groups.get(ns) ?? [];
    list.push(t.name);
    groups.set(ns, list);
  }
  const sorted = [...groups.entries()].sort((a, b) =>
    b[1].length !== a[1].length ? b[1].length - a[1].length : a[0].localeCompare(b[0]),
  );
  const lines: string[] = [];
  let chars = 0;
  let shownGroups = 0;
  for (const [ns, names] of sorted) {
    if (shownGroups >= MAX_GROUP_LINES || chars >= MAX_GROUP_CHARS) break;
    const sortedNames = [...names].sort();
    const samples = sortedNames.slice(0, GROUP_SAMPLE_CAP).map((n) =>
      n.startsWith(`${ns}/`) ? n.slice(ns.length + 1) : n,
    );
    const extra = sortedNames.length - samples.length;
    const suffix = extra > 0 ? `, ... (+${extra} more)` : "";
    const line = `- ${ns} (${sortedNames.length} tools): ${samples.join(", ")}${suffix}`;
    lines.push(line);
    chars += line.length + 1;
    shownGroups += 1;
  }
  const remainingGroups = sorted.length - shownGroups;
  if (remainingGroups > 0) {
    lines.push(`- ... (+${remainingGroups} more namespace(s))`);
  }
  return lines;
}

/** Hint appended below a grouped catalog index. */
function groupedLoadHint(): string {
  return (
    `Grouped by namespace to stay compact (no schemas loaded). ` +
    `Call discover-tools with a server/namespace or keyword as \`query\` (e.g. query: "server"), ` +
    `or load exact tools with \`names: ["tool-a", "tool-b"]\`.`
  );
}

/**
 * One-line tool summary: `name(param: type, …) — first sentence of description`.
 * Description first-sentence keeps the listing terse; the full schema reaches
 * the model via the next iteration's tool list.
 */
function formatToolLine(t: DiscoverableTool): string {
  const params = (t.parameters ?? [])
    .map((p) => `${p.name}: ${p.type}${p.required ? "" : "?"}`)
    .join(", ");
  return `- ${t.name}(${params}) — ${firstSentence(t.description)}`;
}

/** First sentence of a description, at most 140 chars. */
function firstSentence(description: string): string {
  const first = description.split(/(?<=[.!?])\s/)[0] ?? description;
  return first.length > 140 ? `${first.slice(0, 137)}…` : first;
}

/**
 * Rank tools by query relevance. Cheap deterministic scorer:
 *   +5 query is substring of name (raw or separator-normalized), or a query
 *      token equals the canonical/wire/normalized name
 *   +3 query is substring of description (case-insensitive)
 *   +1 per query token that appears in name+description
 *   +2 bonus when 2+ query tokens match in the tool name/namespace
 * Tie-break: more name/namespace token hits first, then shorter name first.
 *
 * Returns the score alongside each tool so the handler can apply a relevance
 * FLOOR — a single incidental common-token hit (score 1) is not a match.
 */
interface ScoredTool {
  readonly tool: DiscoverableTool;
  readonly score: number;
  readonly nameHits: number;
}

/** Compact synonym expansion so natural queries match canonical tool names (e.g. "spawn worker" -> "spawn-agent"). */
const QUERY_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  worker: ["agent", "subagent"],
  subagent: ["agent", "worker"],
  agent: ["worker", "subagent"],
  launch: ["spawn"],
  fork: ["spawn"],
  delegate: ["spawn", "agent"],
  spawn: ["launch", "fork"],
};

function rankByQuery(
  tools: readonly DiscoverableTool[],
  query: string,
): readonly ScoredTool[] {
  const q = query.toLowerCase();
  const queryNorm = normalizeSep(q);
  const tokens = queryTokens(query).filter((t) => t.length >= 2);
  const queryNormKeys = new Set([q, ...tokenMatchKeys(q), ...tokens.flatMap(tokenMatchKeys)]);
  const scored = tools.map((t) => {
    const name = t.name.toLowerCase();
    const nameNorm = normalizeSep(t.name);
    const desc = t.description.toLowerCase();
    const matchKeys = toolMatchKeys(t.name);
    let score = 0;
    let nameHits = 0;
    if (name.includes(q)) score += 5;
    // Separator-normalized substring match (e.g. "list websites" -> "umami/list_websites").
    else if (queryNorm.length >= 2 && nameNorm.includes(queryNorm)) score += 5;
    // A query token that IS the tool name ("notion-search notion-fetch")
    // loads it like a whole-query name hit.
    else if (tokens.includes(name)) score += 5;
    // The wire form (`/` -> `_`) and separator/prefix-normalized forms match canonical names.
    else if (tokens.includes(wireName(name)) || q === wireName(name)) score += 5;
    else if ([...matchKeys].some((k) => queryNormKeys.has(k))) score += 5;
    if (desc.includes(q)) score += 3;
    for (const tok of tokens) {
      if (name.includes(tok)) {
        score += 1;
        nameHits += 1;
      } else if (desc.includes(tok)) {
        score += 1;
      } else {
        const syns = QUERY_SYNONYMS[tok];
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

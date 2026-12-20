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
}

/** Maximum task-relevant tools appended to a query answer. */
const TASK_RELEVANT_APPENDIX_CAP = 4;

/**
 * Default cap on tools one discover-tools call marks discovered. Equal to the
 * query answer's top-match cap, so a confident query answer is unchanged.
 * Cortex run 01M8SV7GWQ4QESSHQEZNEFJ3TN: `discover-tools {}` then a no-match
 * query marked the whole catalog discovered, the visible tools went 3 → 83 →
 * 84, and 5 iterations cost ~254k tokens.
 */
export const DEFAULT_DISCLOSURE_CAP = 8;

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
  const byName = new Map(all.map((t) => [t.name, t] as const));
  const taken = new Set(matches.map((t) => t.name));
  const out: DiscoverableTool[] = [];
  for (const name of names) {
    if (out.length >= TASK_RELEVANT_APPENDIX_CAP) break;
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

      const all = state.getAllToolDefinitions();
      if (all.length === 0) {
        return emptyCatalogAnswer(state.getUnlistedToolCount?.());
      }

      // ── Explicit `names` array: normalized exact lookup only. ──
      if (requestedNames.length > 0) {
        const { matched, unmatched } = resolveByNames(all, requestedNames);
        if (matched.length === 0) {
          return [
            `No tools matched the requested name(s): ${unmatched.join(", ")}.`,
            TOOLS_ONLY_NOTE,
            `Call discover-tools with no arguments to see every available tool by name, or with a sharper keyword as query.`,
          ].join("\n");
        }
        const exactSet = new Set(matched.map((t) => t.name));
        const loaded = yield* disclose(state, matched, exactSet);
        const lines = [
          `Top ${matched.length} TOOLS matching requested name(s) (callable functions — invoke by name with arguments):`,
          TOOLS_ONLY_NOTE,
          ...catalogLines(matched, loaded),
          ...loadHint(matched, loaded),
        ];
        if (unmatched.length > 0) {
          lines.push(`Not found: ${unmatched.join(", ")}.`);
        }
        return lines.join("\n");
      }

      // ── No query: compact name-only catalog index (zero schemas disclosed). ──
      if (!query || query.length === 0) {
        const loaded: ReadonlySet<string> = new Set();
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
          const loaded = yield* disclose(state, matched, exactSet);
          const lines = [
            `Top ${matched.length} TOOLS matching "${query}" (callable functions — invoke by name with arguments):`,
            TOOLS_ONLY_NOTE,
            ...catalogLines(matched, loaded),
            ...loadHint(matched, loaded),
          ];
          if (unmatched.length > 0) {
            lines.push(`Not found: ${unmatched.join(", ")}.`);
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
      const ranked = rankByQuery(all, query);
      const confident = ranked.filter((r) => r.score >= RELEVANCE_FLOOR).slice(0, DEFAULT_DISCLOSURE_CAP);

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
        // Honest exhaustion with ZERO schema blast (FM1 P0, 5,101-trace audit):
        // list the COMPLETE set as compact name-only index lines and do NOT
        // mark any tool discovered.
        const loaded: ReadonlySet<string> = new Set();
        return [
          `Your query "${query}" didn't closely keyword-match any tool by name or ` +
            `description. This is the COMPLETE set of TOOLS (callable functions) ` +
            `available to you — scan it below for the one you need before concluding ` +
            `nothing fits; a real match can still be here even without a keyword hit.`,
          ...catalogLines(all, loaded),
          ...loadHint(all, loaded),
          `If, after checking, genuinely none of the above can do what you need, that ` +
            `capability is NOT available as a tool; do not assume a hidden tool exists ` +
            `beyond this list. Proceed with one ` +
            `of these, or if the task truly cannot be done, say so via final-answer.`,
        ].join("\n");
      }

      const matches = confident.map((r) => r.tool);
      const appendix = taskRelevantAppendix(state, all, matches);
      const loaded = yield* disclose(state, [...matches, ...appendix], exactlyNamed(all, query));
      const loadedAppendix = appendix.filter((t) => loaded.has(t.name));
      const lines = [
        `Top ${matches.length} TOOLS matching "${query}" (callable functions — invoke by name with arguments):`,
        TOOLS_ONLY_NOTE,
        ...catalogLines(matches, loaded),
        ...loadHint(matches, loaded),
      ];
      if (loadedAppendix.length > 0) {
        lines.push("Also needed for this task (now callable):", ...loadedAppendix.map(formatToolLine));
      }
      return lines.join("\n");
    });

function disclosureCap(state: DiscoverToolsState): number {
  return Math.max(1, Math.floor(state.maxDisclosed ?? DEFAULT_DISCLOSURE_CAP));
}

/** Estimated schema tokens of one descriptor: serialized length / 4. */
function estimateSchemaTokens(t: DiscoverableTool): number {
  return Math.ceil(JSON.stringify(t).length / 4);
}

/**
 * Mark the first candidates discovered, deduplicated, within the cap and the
 * schema budget (at least one). Returns the names marked.
 */
function disclose(
  state: DiscoverToolsState,
  candidates: readonly DiscoverableTool[],
  exact: ReadonlySet<string> = new Set(),
): Effect.Effect<ReadonlySet<string>> {
  const cap = disclosureCap(state);
  const picked: DiscoverableTool[] = [];
  const names = new Set<string>();
  let spent = 0;
  // Tools the query names exactly load first and in full: the model asked for
  // them by name, so the schema budget bounds only the ranked extras.
  const ordered = [
    ...candidates.filter((t) => exact.has(t.name)),
    ...candidates.filter((t) => !exact.has(t.name)),
  ];
  for (const t of ordered) {
    if (names.has(t.name)) continue;
    if (picked.length >= cap) break;
    if (!exact.has(t.name)) {
      const cost = estimateSchemaTokens(t);
      if (state.schemaBudget !== undefined && picked.length > 0 && spent + cost > state.schemaBudget) break;
      spent += cost;
    }
    picked.push(t);
    names.add(t.name);
  }
  return Effect.as(markDiscovered(state, picked), names);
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
  requested: readonly string[],
): { readonly matched: readonly DiscoverableTool[]; readonly unmatched: readonly string[] } {
  const byKey = new Map<string, DiscoverableTool>();
  for (const t of tools) {
    for (const key of toolMatchKeys(t.name)) {
      if (!byKey.has(key)) byKey.set(key, t);
    }
  }
  const matched: DiscoverableTool[] = [];
  const seen = new Set<string>();
  const unmatched: string[] = [];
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

/** A loaded tool with its parameters, any other as one index line with no schema. */
function catalogLines(tools: readonly DiscoverableTool[], loaded: ReadonlySet<string>): readonly string[] {
  return tools.map((t) => (loaded.has(t.name) ? formatToolLine(t) : indexLine(t)));
}

/** How to load an index-listed tool. Empty when every listed tool is loaded. */
function loadHint(tools: readonly DiscoverableTool[], loaded: ReadonlySet<string>): readonly string[] {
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

/**
 * Mark tools as discovered so the curator surfaces them in the next iteration's
 * tool schema list. Shared by every return path — a listed tool must be callable.
 */
function markDiscovered(
  state: DiscoverToolsState,
  tools: readonly DiscoverableTool[],
): Effect.Effect<void> {
  return Effect.flatMap(resolveStore(state.discoveredRef, currentDiscoveredToolsStore), (ref) =>
    Ref.update(ref, (set) => {
      const next = new Set(set);
      for (const t of tools) next.add(t.name);
      return next;
    }),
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
 *   +5 query is substring of name, or a query token equals the name
 *   +3 query is substring of description (case-insensitive)
 *   +1 per query token that appears in name+description
 * Tie-break: shorter name first (more specific).
 *
 * Returns the score alongside each tool so the handler can apply a relevance
 * FLOOR — a single incidental common-token hit (score 1) is not a match.
 */
interface ScoredTool {
  readonly tool: DiscoverableTool;
  readonly score: number;
}

function rankByQuery(
  tools: readonly DiscoverableTool[],
  query: string,
): readonly ScoredTool[] {
  const q = query.toLowerCase();
  const tokens = queryTokens(query).filter((t) => t.length >= 2);
  const queryNormKeys = new Set([q, ...tokenMatchKeys(q), ...tokens.flatMap(tokenMatchKeys)]);
  const scored = tools.map((t) => {
    const name = t.name.toLowerCase();
    const desc = t.description.toLowerCase();
    const matchKeys = toolMatchKeys(t.name);
    let score = 0;
    if (name.includes(q)) score += 5;
    // A query token that IS the tool name ("notion-search notion-fetch")
    // loads it like a whole-query name hit.
    else if (tokens.includes(name)) score += 5;
    // The wire form (`/` -> `_`) and separator/prefix-normalized forms match canonical names.
    else if (tokens.includes(wireName(name)) || q === wireName(name)) score += 5;
    else if ([...matchKeys].some((k) => queryNormKeys.has(k))) score += 5;
    if (desc.includes(q)) score += 3;
    for (const tok of tokens) {
      if (name.includes(tok) || desc.includes(tok)) score += 1;
    }
    return { tool: t, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) =>
      b.score - a.score !== 0 ? b.score - a.score : a.tool.name.length - b.tool.name.length,
    );
}

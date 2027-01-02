import { Effect, Ref } from "effect";
import type { ToolDefinition } from "../types.js";
import { ToolExecutionError } from "../errors.js";
import { looksLikeSpillMarker, resolveScratchpadValueFrom } from "../scratchpad-spill.js";
import { healParamNames } from "./arg-healing.js";
import {
  executeRecallStructuredQuery,
  extractRecallArray,
  hasRecallEscapeOrRegexSyntax,
  runEscapeTolerantRecallFallback,
} from "./recall-query.js";
import { currentScratchpadStore, resolveStore } from "./run-tool-stores.js";

/** Default maximum characters returned by a single bounded recall read (`full` or `start`/`maxChars`). */
export const DEFAULT_RECALL_FULL_RETURN_CAP_CHARS = 16_000;

/** Closed list of parameter-name aliases healed onto `key` for `recall` calls. */
export const RECALL_KEY_ALIASES = [
  "result_ref",
  "ref",
  "id",
  "name",
  "entry",
  "entry_key",
] as const;

/** Matches harness-generated recall entry keys (`_tool_result_N` or `res_<hex>`). */
export const RECALL_REF_PATTERN = /^(_tool_result_\d+|res_[0-9a-f]+)$/;

/**
 * Heal closed key-parameter aliases (`result_ref`, `ref`, `id`, `name`,
 * `entry`, `entry_key`) onto `key` when `key` is omitted, deleting the
 * consumed alias from the returned copy so unknown-parameter validation
 * does not reject it. Input is not mutated.
 */
export const healRecallArgs = (
  raw: Readonly<Record<string, unknown>>,
): Record<string, unknown> => {
  const { args, healed } = healParamNames(raw, { key: RECALL_KEY_ALIASES });
  for (const entry of healed) {
    const arrowIdx = entry.indexOf("->");
    if (arrowIdx > 0) {
      delete args[entry.slice(0, arrowIdx)];
    }
  }
  return args;
};

export interface RecallConfig {
  previewLength?: number;
  autoFullThreshold?: number;
  /**
   * Maximum number of entries retained in the recall store. When a write
   * pushes the entry count past `maxEntries`, the oldest entries (FIFO by
   * Map insertion order) are evicted until the store is within the limit.
   * Updating an existing key refreshes its position to most-recent; the key
   * being written is never evicted.
   */
  maxEntries?: number;
  /**
   * Maximum aggregate UTF-8 byte size (`Buffer.byteLength(v, "utf8")`) across
   * all entries in the recall store. A single write whose UTF-8 byte length
   * exceeds `maxTotalBytes` is rejected (`{ saved: false, key, error }`)
   * without mutating the store. Otherwise, oldest entries (FIFO by Map
   * insertion order) are evicted until total bytes fit within `maxTotalBytes`,
   * never evicting the key just written.
   */
  maxTotalBytes?: number;
  /**
   * Hard ceiling on `recall(key, full: true)` in a single call. Without this,
   * a large stored entry (e.g. an http-get result — measured 731K raw tokens
   * for one fetched Wikipedia page) rides out uncapped in one tool response,
   * able to blow the model's context window in a single call. Default 16,000
   * chars (~4K tokens). Exceeding it doesn't fail the call — it returns the
   * first `fullReturnCapChars` plus a hint pointing at segmented recall
   * (start/maxChars or query search) to read the rest.
   */
  fullReturnCapChars?: number;
  /**
   * Optional base directory for resolving spilled scratchpad markers
   * (`<baseDir>/.rax/runs/<runId>/obs/`). Defaults to `process.cwd()`.
   */
  spillBaseDir?: string;
  /**
   * Optional list (or lazy getter) of known/deferred tool names available in
   * the current run (e.g. from `allToolSchemas`). When `recall` misses on an
   * empty store or missing key/query and the requested key or query matches a
   * known tool name, the response includes a 1-line hint pointing to
   * `discover-tools` instead of `recall`.
   */
  knownToolNames?: readonly string[] | (() => readonly string[]);
}

export const recallTool: ToolDefinition = {
  name: "recall",
  description:
    "Run scratchpad: write(key,content), read(key), recall(key, query=...) regex/line search, search(query), or list().",
  parameters: [
    {
      name: "key",
      type: "string",
      description: "Entry key.",
      required: false,
    },
    {
      name: "content",
      type: "string",
      description: "Text to store.",
      required: false,
    },
    {
      name: "query",
      type: "string",
      description: "Line regex/substring (with key) or search all.",
      required: false,
    },
    {
      name: "full",
      type: "boolean",
      description: "Full text (else preview).",
      required: false,
      default: false,
    },
    // Segmented reads. Removed from the advertised schema on 2026-07-10 for
    // token cost (~423 tok/request with long descriptions); restored
    // 2026-11-19 with terse descriptions because the input validator keeps
    // only advertised parameters: unadvertised, these never reached the
    // handler, so every segmented-recall hint the harness emits
    // (`start`/`maxChars`, `lineStart`/`lineCount`, `arrayStart`/`arrayCount`)
    // was dead. Advertise only what the handler below honors.
    { name: "start", type: "number", description: "Char offset.", required: false },
    { name: "maxChars", type: "number", description: "Max chars.", required: false },
    { name: "lineStart", type: "number", description: "Line offset.", required: false },
    { name: "lineCount", type: "number", description: "Lines (def 40).", required: false },
    { name: "arrayStart", type: "number", description: "Array offset.", required: false },
    { name: "arrayCount", type: "number", description: "Items (def 20).", required: false },
    { name: "filter", type: "string", description: "JSON filter: k=v,!=,<,<=,>,>=.", required: false },
    { name: "aggregate", type: "string", description: "JSON agg: count,sum:f,avg:f,min:f,max:f.", required: false },
  ],
  returnType: "object",
  riskLevel: "low",
  timeoutMs: 5_000,
  requiresApproval: false,
  // Write mode targets the per-run scratchpad (runToolStoresSlot, fresh per run), not persistent memory.
  mutatesExternalState: false,
  source: "builtin",
  category: "data",
};

/** Common 1-2 character English function words excluded when longer/meaningful tokens are present. */
const SHORT_QUERY_STOPWORDS = new Set([
  "a", "an", "as", "at", "be", "by", "do", "if", "in", "is",
  "it", "no", "of", "on", "or", "so", "to", "up", "us", "we",
]);

const WRAP_PUNCTUATION_RE = /^[,.;:!?()[\]{}"'`]+|[,.;:!?()[\]{}"'`]+$/g;

/** Regex metacharacters that indicate a query should be attempted as a regular expression. */
const RECALL_REGEX_META_RE = /[\\^$.*+?()[\]{}|]/;
/** Rejects nested quantifiers (e.g. `(a+)+`, `(.*)*`) to guard against catastrophic backtracking. */
const RECALL_NESTED_QUANTIFIER_RE = /(\+|\*|\{\d+,?\d*\})\s*\)?\s*(\+|\*|\{\d+,?\d*\})/;
const RECALL_MAX_REGEX_QUERY_LENGTH = 256;
const RECALL_IN_ENTRY_MAX_MATCHES = 50;
/** Hard cap on a single line snippet returned by `recall` in-entry search. */
export const RECALL_IN_ENTRY_MAX_LINE_CHARS = 500;
const SPILL_MARKER_PATH_RE = /^\[SPILLED_TO_DISK:(.+)\]$/;

/** Clip a single line to `<= maxChars`, centered around the first match when truncated. */
function clipMatchLine(
  line: string,
  query: string,
  matchedTerms: readonly string[],
  compiledRegex: RegExp | undefined,
  maxChars: number = RECALL_IN_ENTRY_MAX_LINE_CHARS,
): { readonly text: string; readonly clipped: boolean } {
  if (line.length <= maxChars) return { text: line, clipped: false };
  let matchIdx = -1;
  if (compiledRegex !== undefined) {
    const m = compiledRegex.exec(line);
    if (m !== null) matchIdx = m.index;
  }
  const lower = line.toLowerCase();
  if (matchIdx === -1) {
    const q = query.trim().toLowerCase();
    if (q.length > 0) matchIdx = lower.indexOf(q);
  }
  if (matchIdx === -1) {
    for (const term of matchedTerms) {
      const idx = lower.indexOf(term.toLowerCase());
      if (idx !== -1) {
        matchIdx = idx;
        break;
      }
    }
  }
  if (matchIdx === -1) matchIdx = 0;

  const half = Math.floor((maxChars - 2) / 2);
  let start = Math.max(0, matchIdx - half);
  let end = start + (maxChars - 2);
  if (end >= line.length) {
    end = line.length;
    start = Math.max(0, end - (maxChars - 1));
  } else if (start === 0) {
    end = Math.min(line.length, maxChars - 1);
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < line.length ? "…" : "";
  return { text: `${prefix}${line.slice(start, end)}${suffix}`, clipped: true };
}

/**
 * Compile `query` as a case-insensitive `RegExp` when it contains regex syntax
 * and passes basic safety bounds. Returns `undefined` for plain keyword queries,
 * unsafe/overlong patterns, or invalid regex syntax so callers fall back safely
 * to literal substring / tokenized search.
 */
const compileSafeRecallRegex = (query: string): RegExp | undefined => {
  const trimmed = query.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > RECALL_MAX_REGEX_QUERY_LENGTH ||
    !RECALL_REGEX_META_RE.test(trimmed) ||
    RECALL_NESTED_QUANTIFIER_RE.test(trimmed)
  ) {
    return undefined;
  }
  try {
    return new RegExp(trimmed, "i");
  } catch {
    return undefined;
  }
};

/**
 * Split a recall search query into deduplicated lowercase search tokens.
 * Retains tokens longer than 2 chars, numeric/digit-bearing tokens (e.g. `42`, `r1`),
 * and meaningful 2-char tokens (e.g. `ts`, `pr`, `id`) while excluding short stopwords
 * when other tokens are present. Falls back to all non-empty tokens if every term is short.
 */
export const tokenizeRecallQuery = (query: string): readonly string[] => {
  const trimmed = query.toLowerCase().trim();
  if (!trimmed) return [];

  const seen = new Set<string>();
  const allTokens: string[] = [];
  for (const raw of trimmed.split(/\s+/)) {
    const cleaned = raw.replace(WRAP_PUNCTUATION_RE, "");
    const token = cleaned.length > 0 ? cleaned : raw;
    if (token.length > 0 && !seen.has(token)) {
      seen.add(token);
      allTokens.push(token);
    }
  }

  const meaningful = allTokens.filter(
    (t) => t.length > 2 || /\d/.test(t) || (t.length === 2 && !SHORT_QUERY_STOPWORDS.has(t)),
  );
  return meaningful.length > 0 ? meaningful : allTokens;
};

const RECALL_SELF_TOOL_NAMES = new Set(["recall", "discover-tools"]);

const normalizeToolName = (name: string): string =>
  name.trim().toLowerCase().replace(/[_-]+/g, "-");

/**
 * Match a recall `key` or `query` against the run's known/deferred tool names
 * (case-insensitive, hyphen/underscore normalized, and MCP namespace suffix
 * aware for `/`, `:`, or `__`). Ignores `recall` and `discover-tools` itself.
 */
const matchKnownToolName = (
  candidate: string | undefined,
  knownToolNames: RecallConfig["knownToolNames"],
): string | undefined => {
  if (candidate === undefined || knownToolNames === undefined) return undefined;
  const trimmed = candidate.trim();
  if (trimmed.length === 0) return undefined;
  const needleLower = trimmed.toLowerCase();
  const needleNorm = normalizeToolName(trimmed);
  if (RECALL_SELF_TOOL_NAMES.has(needleLower) || RECALL_SELF_TOOL_NAMES.has(needleNorm)) {
    return undefined;
  }

  const names = typeof knownToolNames === "function" ? knownToolNames() : knownToolNames;
  if (names.length === 0) return undefined;

  let suffixMatch: string | undefined;
  for (const rawName of names) {
    const toolTrimmed = rawName.trim();
    if (toolTrimmed.length === 0) continue;
    const toolLower = toolTrimmed.toLowerCase();
    const toolNorm = normalizeToolName(toolTrimmed);
    if (RECALL_SELF_TOOL_NAMES.has(toolLower) || RECALL_SELF_TOOL_NAMES.has(toolNorm)) {
      continue;
    }
    if (toolLower === needleLower || toolNorm === needleNorm) {
      return toolTrimmed;
    }
    if (suffixMatch === undefined) {
      const sepMatch = /(?:\/|:|__)([^/:]+)$/.exec(toolTrimmed);
      if (sepMatch !== null) {
        const tail = sepMatch[1]!;
        if (tail.toLowerCase() === needleLower || normalizeToolName(tail) === needleNorm) {
          suffixMatch = toolTrimmed;
        }
      }
    }
  }
  return suffixMatch;
};

const formatDeferredToolHint = (toolName: string): string =>
  `${JSON.stringify(toolName)} is a tool name, not a scratchpad entry — call discover-tools({"names": [${JSON.stringify(toolName)}]}) to load it instead of recall.`;

/**
 * Build the `recall` handler.
 *
 * @param explicitStoreRef - Store to read/write. Omit (pass `undefined`) to
 *   resolve the CURRENT run's scratchpad from `runToolStoresSlot` at each
 *   invocation — run isolation then comes from the run scope.
 * @param config - Preview/threshold tuning.
 */
export const makeRecallHandler =
  (explicitStoreRef?: Ref.Ref<Map<string, string>>, config?: RecallConfig) =>
  (args: Record<string, unknown>): Effect.Effect<unknown, ToolExecutionError> =>
    Effect.gen(function* () {
      const healedArgs = healRecallArgs(args);
      const storeRef = yield* resolveStore(explicitStoreRef, currentScratchpadStore);
      const previewLength = config?.previewLength ?? 200;
      const autoFullThreshold = config?.autoFullThreshold ?? 300;
      const fullReturnCapChars = config?.fullReturnCapChars ?? DEFAULT_RECALL_FULL_RETURN_CAP_CHARS;
      const maxEntries = config?.maxEntries;
      const maxTotalBytes = config?.maxTotalBytes;

      let key = healedArgs.key as string | undefined;
      let content = healedArgs.content as string | undefined;
      const query = healedArgs.query as string | undefined;
      const filter = typeof healedArgs.filter === "string" ? healedArgs.filter : undefined;
      const aggregate = typeof healedArgs.aggregate === "string" ? healedArgs.aggregate : undefined;
      const full = healedArgs.full as boolean | undefined;
      const start = typeof healedArgs.start === "number" ? Math.max(0, Math.floor(healedArgs.start)) : undefined;
      const maxCharsArg =
        typeof healedArgs.maxChars === "number" ? Math.max(1, Math.floor(healedArgs.maxChars)) : undefined;
      const maxChars = maxCharsArg ?? previewLength;
      const lineStart =
        typeof healedArgs.lineStart === "number" ? Math.max(0, Math.floor(healedArgs.lineStart)) : undefined;
      const lineCount =
        typeof healedArgs.lineCount === "number" ? Math.max(1, Math.floor(healedArgs.lineCount)) : 40;
      const arrayStart =
        typeof healedArgs.arrayStart === "number" ? Math.max(0, Math.floor(healedArgs.arrayStart)) : undefined;
      const arrayCount =
        typeof healedArgs.arrayCount === "number" ? Math.max(1, Math.floor(healedArgs.arrayCount)) : 20;

      const hasReadFlag =
        full === true ||
        start !== undefined ||
        maxCharsArg !== undefined ||
        query !== undefined ||
        filter !== undefined ||
        aggregate !== undefined ||
        lineStart !== undefined ||
        typeof healedArgs.lineCount === "number" ||
        arrayStart !== undefined ||
        typeof healedArgs.arrayCount === "number";

      // When `key` is accompanied by read flags (`full`, `start`, `maxChars`,
      // `query`, `lineStart`/`lineCount`, `arrayStart`/`arrayCount`) AND stray
      // `content`, treat the call unambiguously as a READ so stray `content`
      // never overwrites the stored entry (trace 01MAYP8G2HXMCAJQFG87RHWMQT).
      if (key !== undefined && content !== undefined && hasReadFlag) {
        content = undefined;
      }

      // ── Write mode
      if (key !== undefined && content !== undefined) {
        const writeKey = key;
        const writeContent = content;
        // Protect harness auto-stored keys (`_tool_result_N` / `res_<hex>`) from accidental overwrite.
        if (RECALL_REF_PATTERN.test(writeKey)) {
          return {
            saved: false,
            key: writeKey,
            error:
              `Key ${JSON.stringify(writeKey)} is a reserved auto-stored tool result and cannot be overwritten. ` +
              `Read it with recall({"key": ${JSON.stringify(writeKey)}, "full": true}) or store your notes under a custom key name instead.`,
          };
        }
        // Spill markers are harness-authored; a model-written one would point reads at arbitrary files.
        if (looksLikeSpillMarker(writeContent)) {
          return { saved: false, key: writeKey, error: "content may not begin with the reserved spill marker prefix" };
        }
        const contentBytes = Buffer.byteLength(writeContent, "utf8");
        if (maxTotalBytes !== undefined && contentBytes > maxTotalBytes) {
          return {
            saved: false,
            key: writeKey,
            error: `content size (${contentBytes} bytes) exceeds recall maxTotalBytes (${maxTotalBytes})`,
          };
        }
        const evicted = yield* Ref.modify(storeRef, (m): readonly [readonly string[], Map<string, string>] => {
          const next = new Map(m);
          next.delete(writeKey);
          next.set(writeKey, writeContent);

          const evictedKeys: string[] = [];
          if (maxEntries !== undefined || maxTotalBytes !== undefined) {
            let totalBytes = 0;
            if (maxTotalBytes !== undefined) {
              for (const v of next.values()) {
                totalBytes += Buffer.byteLength(v, "utf8");
              }
            }
            for (const candidateKey of next.keys()) {
              if (candidateKey === writeKey) break;
              const overEntries = maxEntries !== undefined && next.size > maxEntries;
              const overBytes = maxTotalBytes !== undefined && totalBytes > maxTotalBytes;
              if (!overEntries && !overBytes) break;
              const removed = next.get(candidateKey);
              next.delete(candidateKey);
              evictedKeys.push(candidateKey);
              if (maxTotalBytes !== undefined && removed !== undefined) {
                totalBytes -= Buffer.byteLength(removed, "utf8");
              }
            }
          }
          return [evictedKeys, next];
        });
        return {
          saved: true,
          key: writeKey,
          bytes: writeContent.length,
          preview: writeContent.slice(0, previewLength),
          ...(evicted.length > 0 ? { evicted } : {}),
        };
      }

      const store = yield* Ref.get(storeRef);

      // ── Content-as-key read healing: when a model passes the entry key under
      // `content` alongside read flags, heal to READ mode if `content` matches
      // a stored key or a harness ref (`_tool_result_N` / `res_<hex>`). Bare
      // `{ content }` or non-matching text preserves the write error below.
      if (key === undefined && typeof content === "string") {
        if (hasReadFlag && (store.has(content) || RECALL_REF_PATTERN.test(content))) {
          key = content;
          content = undefined;
        }
      }

      // ── Entry arguments without a key. `content`, `full` and the section
      // arguments apply to one entry; without a key the call would fall through to
      // LIST, which the model did not ask for (Cortex trace
      // 01M8QXTKE96Z6MA4YKZFJ6X9SD: `recall({"_tool_result_10": "2", maxChars: 2500})`
      // returned the index, the stored key having been sent as an argument name).
      // A write without a key would lose the content, so it fails. A read
      // without a key (Cortex run 01M8SV7GWQ4QESSHQEZNEFJ3TN: three
      // `recall({start, maxChars})` calls failed in a row) gets the entry list
      // plus a hint naming `key`: the list holds the names the read needs.
      let readHint: string | undefined;
      if (key === undefined && query === undefined) {
        const readArgs = [
          "start",
          "maxChars",
          "lineStart",
          "lineCount",
          "arrayStart",
          "arrayCount",
          "filter",
          "aggregate",
        ].filter(
          (name) => healedArgs[name] !== undefined && healedArgs[name] !== null,
        );
        if (full === true) readArgs.unshift("full");
        if (content !== undefined) {
          return yield* Effect.fail(
            new ToolExecutionError({
              message:
                `recall: content is stored under a name, so the call needs "key" as its own argument. ` +
                `Write: recall({"key": "<name>", "content": "<text>"}). ` +
                `recall() with no arguments lists the stored entries.`,
              toolName: "recall",
              input: healedArgs,
            }),
          );
        }
        if (readArgs.length > 0) {
          const section = readArgs.filter((name) => name !== "full").map((name) => `"${name}": ${String(healedArgs[name])}`);
          const example = section.length > 0 ? section.join(", ") : `"full": true`;
          readHint =
            `${readArgs.join(", ")} read ONE stored entry, so pass its name as "key". No key was given, so this ` +
            `lists the entries instead. Read one: recall({"key": "<entry name from the list>", ${example}}).`;
        }
      }

      // ── Search mode
      if (query !== undefined && key === undefined) {
        const terms = tokenizeRecallQuery(query);
        if (terms.length === 0) return { query, matches: [], totalMatches: 0 };

        const matches = [...store.entries()]
          .map(([k, raw]) => {
            const v = resolveScratchpadValueFrom(raw, config?.spillBaseDir);
            const lower = v.toLowerCase();
            let score = 0;
            for (const term of terms) {
              let idx = 0;
              while ((idx = lower.indexOf(term, idx)) !== -1) { score++; idx += term.length; }
            }
            const norm = v.length > 0 ? score / Math.sqrt(v.length) : 0;
            return { key: k, excerpt: v.slice(0, previewLength), score: norm };
          })
          .filter((m) => m.score > 0)
          .sort((a, b) => b.score - a.score);

        if (matches.length === 0) {
          const matchedTool = matchKnownToolName(query, config?.knownToolNames);
          if (matchedTool !== undefined) {
            return {
              query,
              matches,
              totalMatches: 0,
              hint: formatDeferredToolHint(matchedTool),
            };
          }
        }

        return { query, matches, totalMatches: matches.length };
      }

      // ── Read mode
      if (key !== undefined) {
        const rawValue = store.get(key);
        if (rawValue === undefined) {
          const matchedTool =
            matchKnownToolName(key, config?.knownToolNames) ??
            matchKnownToolName(query, config?.knownToolNames);
          return matchedTool !== undefined
            ? { found: false, key, hint: formatDeferredToolHint(matchedTool) }
            : { found: false, key };
        }
        const value = resolveScratchpadValueFrom(rawValue, config?.spillBaseDir);
        const spillMatch = SPILL_MARKER_PATH_RE.exec(rawValue);
        const spilledPath = spillMatch !== null && value !== rawValue ? spillMatch[1] : undefined;

        // Structured JSON/NDJSON deterministic filter + aggregate mode
        if (filter !== undefined || aggregate !== undefined) {
          return executeRecallStructuredQuery(key, value, { filter, aggregate });
        }

        // JSON array slice mode for large structured payloads (unwraps http-get {body} and record wrappers)
        if (arrayStart !== undefined) {
          const extracted = extractRecallArray(value);
          if (!extracted.ok) {
            return { found: true, key, mode: "array", error: extracted.error };
          }
          const items = extracted.items.slice(arrayStart, arrayStart + arrayCount);
          const totalItems = extracted.items.length;
          const nextArrayStart = arrayStart + items.length;
          return {
            found: true,
            key,
            mode: "array",
            items,
            totalItems,
            arrayStart,
            arrayCount: items.length,
            hasMore: nextArrayStart < totalItems,
            nextArrayStart,
          };
        }

        // Line-range mode for large text payloads
        if (lineStart !== undefined) {
          const lines = value.split("\n");
          const segmentLines = lines.slice(lineStart, lineStart + lineCount);
          const nextLineStart = lineStart + segmentLines.length;
          return {
            found: true,
            key,
            mode: "lines",
            content: segmentLines.join("\n"),
            totalLines: lines.length,
            lineStart,
            lineCount: segmentLines.length,
            hasMore: nextLineStart < lines.length,
            nextLineStart,
          };
        }

        // Character-range mode for large binary-ish / dense text payloads
        if (start !== undefined) {
          const boundedMaxChars = Math.min(maxChars, fullReturnCapChars);
          const segment = value.slice(start, start + boundedMaxChars);
          const nextStart = start + segment.length;
          const hasMore = nextStart < value.length;
          return {
            found: true,
            key,
            mode: "chars",
            content: segment,
            totalChars: value.length,
            start,
            maxChars: segment.length,
            hasMore,
            nextStart,
            ...(hasMore
              ? {
                  hint:
                    `Showing chars ${start}-${nextStart} of ${value.length}. ` +
                    `Continue with recall({"key": ${JSON.stringify(key)}, "start": ${nextStart}, "maxChars": ${fullReturnCapChars}}) ` +
                    `or search with recall({"key": ${JSON.stringify(key)}, "query": "<keywords>"}).`,
                }
              : {}),
          };
        }

        // In-entry line search mode (key + query): supports case-insensitive
        // regex (with safe fallback to literal/tokenized substring matching),
        // bounded by both line count and fullReturnCapChars.
        if (query !== undefined) {
          const trimmedQuery = query.trim();
          const q = trimmedQuery.toLowerCase();
          if (!q) {
            return {
              found: true,
              key,
              mode: "in-entry-search",
              query,
              matches: [],
              totalMatches: 0,
              truncated: false,
            };
          }

          const compiledRegex = compileSafeRecallRegex(trimmedQuery);
          const terms = tokenizeRecallQuery(query);
          if (compiledRegex === undefined && terms.length === 0) {
            return {
              found: true,
              key,
              mode: "in-entry-search",
              query,
              matches: [],
              totalMatches: 0,
              truncated: false,
            };
          }

          const normalizedPhrase = q.replace(/\s+/g, " ");
          const exactPhraseBoost = Math.max(terms.length, 1) + 1;
          const lines = value.split("\n");

          type ScoredMatch = {
            readonly lineNumber: number;
            readonly line: string;
            readonly score: number;
            readonly matchedTerms: readonly string[];
            readonly exactPhrase: boolean;
          };

          let scored: ScoredMatch[];

          if (compiledRegex !== undefined) {
            scored = [];
            for (let idx = 0; idx < lines.length; idx++) {
              const line = lines[idx]!;
              const lower = line.toLowerCase();
              const exactPhrase =
                lower.includes(q) || lower.replace(/\s+/g, " ").includes(normalizedPhrase);
              const regexMatched = compiledRegex.test(line);
              if (!regexMatched && !exactPhrase) continue;
              const score = (regexMatched ? 1 : 0) + (exactPhrase ? exactPhraseBoost : 0);
              scored.push({
                lineNumber: idx,
                line,
                score,
                matchedTerms: regexMatched ? [trimmedQuery] : [],
                exactPhrase,
              });
            }
            scored.sort((a, b) => b.score - a.score || a.lineNumber - b.lineNumber);
          } else {
            // Strict 3-tier ranking:
            //   Tier 1: exact normalized substring match
            //   Tier 2: lines matching ALL non-trivial query tokens (AND match)
            //   Tier 3: IDF/rarest-token weighted partial matches ONLY when Tier 1 & Tier 2 are empty
            const tier1: ScoredMatch[] = [];
            const tier2: ScoredMatch[] = [];
            const partialCandidates: Array<{
              readonly lineNumber: number;
              readonly line: string;
              readonly matchedTerms: readonly string[];
            }> = [];
            const termDocFreq = new Map<string, number>();

            for (let idx = 0; idx < lines.length; idx++) {
              const line = lines[idx]!;
              const lower = line.toLowerCase();
              const exactPhrase =
                lower.includes(q) || lower.replace(/\s+/g, " ").includes(normalizedPhrase);
              const matchedTerms: string[] = [];
              for (const term of terms) {
                if (lower.includes(term)) {
                  matchedTerms.push(term);
                  termDocFreq.set(term, (termDocFreq.get(term) ?? 0) + 1);
                }
              }
              if (exactPhrase) {
                tier1.push({
                  lineNumber: idx,
                  line,
                  score: matchedTerms.length + exactPhraseBoost,
                  matchedTerms,
                  exactPhrase: true,
                });
              } else if (terms.length > 0 && matchedTerms.length === terms.length) {
                tier2.push({
                  lineNumber: idx,
                  line,
                  score: matchedTerms.length,
                  matchedTerms,
                  exactPhrase: false,
                });
              } else if (matchedTerms.length > 0) {
                partialCandidates.push({ lineNumber: idx, line, matchedTerms });
              }
            }

            if (tier1.length > 0 || tier2.length > 0) {
              tier1.sort((a, b) => b.score - a.score || a.lineNumber - b.lineNumber);
              tier2.sort((a, b) => b.score - a.score || a.lineNumber - b.lineNumber);
              scored = [...tier1, ...tier2];
            } else {
              const totalLines = lines.length;
              scored = partialCandidates.map((cand) => {
                let idfScore = 0;
                for (const term of cand.matchedTerms) {
                  const df = termDocFreq.get(term) ?? 0;
                  idfScore += Math.log((totalLines + 1) / (df + 1)) + 1;
                }
                return {
                  lineNumber: cand.lineNumber,
                  line: cand.line,
                  score: Number(idfScore.toFixed(4)),
                  matchedTerms: cand.matchedTerms,
                  exactPhrase: false,
                };
              });
              scored.sort((a, b) => b.score - a.score || a.lineNumber - b.lineNumber);
            }
          }

          if (scored.length === 0 && hasRecallEscapeOrRegexSyntax(trimmedQuery)) {
            scored = runEscapeTolerantRecallFallback(lines, trimmedQuery);
          }

          const matchLimit =
            typeof healedArgs.lineCount === "number"
              ? Math.min(lineCount, RECALL_IN_ENTRY_MAX_MATCHES)
              : RECALL_IN_ENTRY_MAX_MATCHES;
          const searchCharCap =
            maxCharsArg !== undefined
              ? Math.min(maxCharsArg, fullReturnCapChars)
              : fullReturnCapChars;

          const candidateCap = scored.slice(0, matchLimit);
          const selected: ScoredMatch[] = [];
          let usedChars = 0;
          let charTruncated = false;
          const lineCap = Math.min(RECALL_IN_ENTRY_MAX_LINE_CHARS, searchCharCap);

          for (const item of candidateCap) {
            const { text: boundedLine, clipped } = clipMatchLine(
              item.line,
              trimmedQuery,
              item.matchedTerms,
              compiledRegex,
              lineCap,
            );
            if (clipped) charTruncated = true;
            if (selected.length > 0 && usedChars + boundedLine.length > searchCharCap) {
              charTruncated = true;
              break;
            }
            selected.push(clipped ? { ...item, line: boundedLine } : item);
            usedChars += boundedLine.length;
          }

          // Deduplicate +/-1 context lines across returned matches: never repeat a
          // returned match line or a neighbor already attached to an earlier match,
          // and keep context within the remaining char budget.
          const emittedLines = new Set<number>(selected.map((m) => m.lineNumber));
          const matches = selected.map((m) => {
            const context: Array<{ readonly lineNumber: number; readonly line: string }> = [];
            for (const neighborIdx of [m.lineNumber - 1, m.lineNumber + 1]) {
              if (neighborIdx < 0 || neighborIdx >= lines.length) continue;
              if (emittedLines.has(neighborIdx)) continue;
              const rawNeighbor = lines[neighborIdx]!;
              if (rawNeighbor.trim().length === 0) continue;
              const neighborLine =
                rawNeighbor.length > lineCap ? `${rawNeighbor.slice(0, lineCap - 1)}…` : rawNeighbor;
              if (usedChars + neighborLine.length > searchCharCap) continue;
              emittedLines.add(neighborIdx);
              usedChars += neighborLine.length;
              context.push({ lineNumber: neighborIdx, line: neighborLine });
            }
            return {
              lineNumber: m.lineNumber,
              line: m.line,
              score: m.score,
              matchedTerms: m.matchedTerms,
              ...(m.exactPhrase ? { exactPhrase: true } : {}),
              ...(context.length > 0 ? { context } : {}),
            };
          });

          const totalMatches = scored.length;
          const truncated = totalMatches > selected.length || charTruncated;
          const truncationHint = truncated
            ? spilledPath !== undefined
              ? `Showing ${matches.length} of ${totalMatches} matches (truncated). Full data is spilled at ${spilledPath} — use shell-execute (e.g. jq or grep) on that file for complete scans or aggregations.`
              : `Showing ${matches.length} of ${totalMatches} matches (truncated). Narrow your query or read in sections with start/maxChars or lineStart/lineCount.`
            : undefined;

          return {
            found: true,
            key,
            mode: "in-entry-search",
            query,
            matches,
            totalMatches,
            truncated,
            ...(truncationHint !== undefined ? { hint: truncationHint } : {}),
          };
        }

        // maxChars without start: the first maxChars chars (Cortex trace
        // 01M8QXTKE96Z6MA4YKZFJ6X9SD: maxChars 3000 on a 2159-char entry
        // returned a 200-char preview). Still bounded by fullReturnCapChars.
        if (maxCharsArg !== undefined) {
          const take = Math.min(maxCharsArg, fullReturnCapChars);
          const head = value.slice(0, take);
          const truncated = head.length < value.length;
          return truncated
            ? { key, content: head, bytes: value.length, truncated, nextStart: head.length }
            : { key, content: head, bytes: value.length, truncated };
        }

        const returnFull = full || value.length <= autoFullThreshold;
        if (returnFull) {
          if (value.length > fullReturnCapChars) {
            return {
              key,
              content: value.slice(0, fullReturnCapChars),
              bytes: value.length,
              truncated: true,
              cappedAt: fullReturnCapChars,
              hint:
                `Full content is ${value.length} chars — exceeds the ${fullReturnCapChars}-char ` +
                `safety cap for one recall({"key": ${JSON.stringify(key)}, "full": true}) call, showing the first ${fullReturnCapChars}. ` +
                `Read the rest with recall({"key": ${JSON.stringify(key)}, "start": ${fullReturnCapChars}, "maxChars": ${fullReturnCapChars}}) ` +
                `or search with recall({"key": ${JSON.stringify(key)}, "query": "<keywords>"}).`,
            };
          }
          return { key, content: value, bytes: value.length, truncated: false };
        }
        return { key, preview: value.slice(0, previewLength), bytes: value.length, truncated: true };
      }

      // ── List mode
      const entries = [...store.entries()].map(([k, raw]) => {
        const v = resolveScratchpadValueFrom(raw, config?.spillBaseDir);
        return {
          key: k,
          bytes: v.length,
          preview: v.slice(0, 100),
          type: k.startsWith("_") ? "auto" : "agent",
        };
      });
      const listing = { entries, totalEntries: entries.length, totalBytes: entries.reduce((s, e) => s + e.bytes, 0) };
      // Hint first: it must not sit below a long entry list.
      return readHint === undefined ? listing : { hint: readHint, ...listing };
    });

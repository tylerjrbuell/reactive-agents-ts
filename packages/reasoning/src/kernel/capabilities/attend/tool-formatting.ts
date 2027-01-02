/**
 * kernel/utils/tool-formatting.ts — Tool schema formatting, tool-relevance
 * filtering, the notice for an oversize tool result, and novelty-ratio
 * computation.
 *
 * Extracted from tool-utils.ts. All functions are pure (no Effect dependencies).
 */

import type { ShellCommandPolicy, ToolParameter } from "@reactive-agents/tools";
import { renderRecallHint } from "../../../assembly/ref-grammar.js";

// ── Tool Schema Formatting ────────────────────────────────────────────────────

/**
 * One tool parameter as the kernel sees it: the tools package's
 * `ToolParameter` (every field — `items`, `enum`, `additionalProperties`,
 * `semantic`, ...) with `description` and `required` optional, since kernel
 * schemas also come from minimal producers (meta-tools, assembly input).
 * `type` stays `string` so those producers stay source-compatible.
 * Derived, never re-declared, so a field added to `ToolParameter` reaches the
 * kernel, the healing pipeline and the wire schema without a hand-written copy.
 */
export type ToolParamSchema = Readonly<Omit<ToolParameter, "type" | "description" | "required">> & {
  readonly type: string;
  readonly description?: string;
  readonly required?: boolean;
};

const TOOL_PARAMETER_TYPES: ReadonlySet<string> = new Set<ToolParameter["type"]>([
  "string",
  "number",
  "boolean",
  "object",
  "array",
]);

function isToolParameterType(type: string): type is ToolParameter["type"] {
  return TOOL_PARAMETER_TYPES.has(type);
}

/**
 * The tools package's `ToolParameter` for a kernel parameter, so the value can
 * go to `toParameterJsonSchema` (the one wire projection). Absent
 * `description` becomes `""`, absent `required` becomes `false`, and a `type`
 * outside the `ToolParameter` vocabulary becomes `"string"` (the wire default
 * for a missing type).
 */
export function toToolParameter(p: ToolParamSchema): ToolParameter {
  return {
    ...p,
    type: isToolParameterType(p.type) ? p.type : "string",
    description: p.description ?? "",
    required: p.required ?? false,
  };
}

export interface ToolSchema {
  readonly name: string;
  readonly description: string;
  readonly parameters: readonly ToolParamSchema[];
  /** Human-readable return shape, when supplied by the tool definition. */
  readonly returnType?: string;
  /**
   * Which channel this tool belongs to (control-plane design,
   * 2026-08-08-control-plane-vs-meta-tools). `"domain"` (default) = the agent
   * calls it to affect the world; `"harness"` = an agent↔harness coordination
   * affordance (terminate / discover / recall). The invariant: no `"harness"`
   * tool occupies a provider FC slot when the model's dialect is `native-fc`
   * (there the harness reads control from the response shape — no-tool-call =
   * done — so a harness tool is pure token tax + misuse temptation). Absent =>
   * treated as `"domain"`; harness membership is otherwise derived from
   * `META_TOOLS` (single source) at the wire-build site.
   */
  readonly scope?: "domain" | "harness";
  /**
   * Risk level from the tool definition (`ToolDefinition.riskLevel`), when the
   * schema producer carries it. The text-call parser executes a call EMBEDDED
   * in an expression or assignment (`const x = fileRead(...)`) only for
   * `"low"`; absent counts as not-low (the call reprompts instead).
   */
  readonly riskLevel?: "low" | "medium" | "high" | "critical";
  /**
   * Whether calling this tool can change state outside the agent (send a
   * message, write a record). `false` = provably read-only; `undefined` =
   * unknown, which every consumer must treat as "may mutate". The
   * satisfiability preflight abstains an action-required task only when EVERY
   * visible domain tool is flagged `false`.
   */
  readonly mutatesExternalState?: boolean;
  /**
   * The tool's effect class (mirrors `ToolEffect` in `@reactive-agents/tools`,
   * derived there from `mutatesExternalState` + approval). Only `"read"` makes
   * a tool plan-recon eligible (`policy/plan-recon.ts`); `"write"`, `"unknown"`
   * and absent never are.
   */
  readonly effect?: "read" | "write" | "destructive" | "unknown";
  /**
   * The executables a command-running tool may run (`ToolDefinition.commandPolicy`,
   * tools package). Plan producers render it next to the tool so a planner never
   * spends a step confirming a command exists (`policy/shell-commands-text.ts`).
   */
  readonly commandPolicy?: ShellCommandPolicy;
}

/** Format tool schemas for LLM consumption.
 * compact (default): "tool_name({param: type}) — description"
 * verbose: multi-line with required/optional markers
 */
export function formatToolSchemas(schemas: readonly ToolSchema[], verbose = false): string {
  if (verbose) {
    return schemas
      .map((s) => {
        const params = s.parameters
          .map((p) => `  - ${p.name} (${p.type}${p.required ? ", required" : ""}): ${p.description ?? ""}`)
          .join("\n");
        return `${s.name}: ${s.description}\n${params}`;
      })
      .join("\n\n");
  }
  return schemas
    .map((s) => {
      if (s.parameters.length === 0) return `- ${s.name}() — ${s.description}`;
      const params = s.parameters
        .map((p) => `"${p.name}": "${p.type}${p.required ? " (required)" : " (optional)"}"`)
        .join(", ");
      return `- ${s.name}({${params}}) — ${s.description}`;
    })
    .join("\n");
}

/**
 * How much of a tool's description prose a trimmed text listing keeps:
 * - `"none"`: no prose.
 * - `"constraints"`: full tool description (lossless, no regex stripping).
 * - `"summary"`: the first sentence of the tool description.
 */
export type CompactDescriptionMode = "none" | "constraints" | "summary";

/**
 * Description trimmer for compact in-prompt tool listings.
 */
export function compactToolDescription(tool: ToolSchema, mode: CompactDescriptionMode): string {
  if (mode === "none") return "";
  const desc = (tool.description ?? "").trim();
  if (desc.length === 0) return "";
  if (mode === "constraints") return desc;
  return desc.split(/(?<=[.!?])\s+/)[0]?.trim() ?? "";
}

/**
 * Compact tool format — name and param types, optional description/enum hint.
 * With `callConstraints`, enum values replace the bare type (`a|b|c`) and the
 * tool description follows the signature.
 */
export function formatToolSchemaCompact(tool: ToolSchema, callConstraints = false): string {
  const note = compactToolDescription(tool, callConstraints ? "constraints" : "none");
  const suffix = note.length > 0 ? ` — ${note}` : "";
  if (tool.parameters.length === 0) return `- ${tool.name}()${suffix}`;
  const params = tool.parameters
    .map((p) => {
      const type = callConstraints && p.enum !== undefined && p.enum.length > 0 ? p.enum.join("|") : p.type;
      return `${p.name}: ${type}${p.required ? "" : "?"}`;
    })
    .join(", ");
  return `- ${tool.name}(${params})${suffix}`;
}

// The recovery-hint parameter render (`formatToolParametersForRecovery`) lives
// in `recovery-schema.ts` since 2026-12-02, next to error-path resolution.

/**
 * Micro tool format — name and description only, no parameters. ~8 tokens per tool.
 * Used for collapsed/inactive tools in tier-compressed system prompts.
 */
export function formatToolSchemaMicro(tool: ToolSchema): string {
  const desc = tool.description ?? "";
  const truncated = desc.length > 80 ? `${desc.slice(0, 77)}...` : desc;
  return `${tool.name}: ${truncated}`;
}

export interface FilteredTools {
  primary: readonly ToolSchema[];   // mentioned in task — full schema
  secondary: readonly ToolSchema[]; // not mentioned — compact/collapsed
}

/**
 * Extract action keywords from a task description for fuzzy tool matching.
 * Maps common task verbs/nouns to tool-relevant terms.
 */
const TASK_KEYWORD_MAP: Record<string, readonly string[]> = {
  "send": ["send", "message", "notify", "signal"],
  "message": ["send", "message", "signal", "chat"],
  "search": ["search", "find", "query", "lookup"],
  "fetch": ["get", "list", "read", "fetch", "retrieve"],
  "commit": ["commit", "git", "list_commits", "get_commit"],
  "pull request": ["pull_request", "pr", "merge"],
  "issue": ["issue", "bug", "ticket"],
  "write": ["write", "create", "save", "file"],
  "read": ["read", "get", "file", "content"],
  "summarize": ["search", "read", "get"],
  "analyze": ["search", "read", "get", "code"],
  "repository": ["repo", "repository", "github", "branch"],
};

/** Slug tokens too generic to use alone for namespaced-tool primary classification. */
const GENERIC_SLUG_TOKENS = new Set([
  "list", "get", "create", "update", "delete", "add", "set", "check",
  "find", "fetch", "read", "write", "send", "push", "pull", "from",
  "make", "edit", "open", "close", "move", "copy", "show", "view",
  "repo", "repository", "file", "files", "branch", "branches",
  "content", "contents", "data", "info", "item", "items",
  "name", "path", "type", "user", "users", "team", "org",
  "message", "messages", "comment", "comments", "release", "releases",
  "latest", "label", "labels", "status", "result", "results",
  "request", "review", "search", "code", "tags", "group",
  "pending", "reply", "issue", "issues",
]);

/**
 * Split tool schemas into primary (mentioned in task) and secondary (other).
 * Primary tools get full descriptions; secondary get compact name+types only.
 *
 * Matching uses three strategies:
 * 1. Name matching — tool name (or slug) appears in task text
 * 2. Description matching — task keywords appear in tool description
 * 3. Semantic keyword expansion — task verbs map to related tool terms
 */
export function filterToolsByRelevance(
  taskDescription: string,
  schemas: readonly ToolSchema[],
): FilteredTools {
  const taskLower = taskDescription.toLowerCase();
  const taskWords = taskLower.split(/\s+/);
  const primary: ToolSchema[] = [];
  const secondary: ToolSchema[] = [];

  // Expand task keywords using the semantic map
  const expandedKeywords = new Set<string>();
  for (const word of taskWords) {
    expandedKeywords.add(word);
    for (const [trigger, synonyms] of Object.entries(TASK_KEYWORD_MAP)) {
      // Reverse direction (task word is a prefix/fragment of a trigger) needs a
      // length floor: "a"/"to" are substrings of nearly every trigger (#249).
      if (word.includes(trigger) || (word.length >= 3 && trigger.includes(word))) {
        for (const syn of synonyms) expandedKeywords.add(syn);
      }
    }
  }

  for (const tool of schemas) {
    const isNamespaced = tool.name.includes("/");
    const localSlug = isNamespaced
      ? (tool.name.split("/").pop()?.toLowerCase() ?? "")
      : tool.name.toLowerCase();

    if (isNamespaced) {
      // Namespaced MCP tools (e.g. "github/list_commits"):
      // ONLY match by local slug — never by description or namespace name.
      // This prevents all 40+ "github/*" tools from being primary when task says "GitHub".
      const localSlugSpaced = localSlug.replace(/[-_]/g, " ");
      // Check 1: full local slug appears verbatim in task (e.g. "list_commits" in task)
      const fullSlugMatch = taskLower.includes(localSlug) || taskLower.includes(localSlugSpaced);
      // Check 2: distinctive slug parts (non-generic action verbs) match raw task words.
      // Uses raw task words — NOT expanded keywords — to avoid matching all tools in a
      // namespace just because the task mentions the namespace (e.g. "GitHub").
      // A slug part that repeats the namespace ("notion" in notion/notion-search)
      // is not distinctive either (2026-12-01: a task naming Notion marked all 77
      // Notion tools relevant). Plurals match their singular ("pages" ~ "page").
      const distinctiveParts = namespacedSlugParts(tool.name).filter(isDistinctiveSlugPart);
      // If the tool has distinctive parts, require at least one to be in the task.
      // If all parts are generic (e.g. "get_data"), fall back to full-slug verbatim.
      const stemmedWords = stemmedTaskWords(taskLower);
      const slugPartsMatch = distinctiveParts.length > 0
        ? distinctiveParts.some((sp) => stemmedWords.has(stemWord(sp)))
        : false;
      (fullSlugMatch || slugPartsMatch ? primary : secondary).push(tool);
    } else {
      // Built-in tools: use all three matching strategies
      const nameVariants = [
        tool.name.toLowerCase(),
        localSlug,
        tool.name.toLowerCase().replace(/[-_]/g, " "),
      ];
      const nameMentioned = nameVariants.some((v) => v && taskLower.includes(v));

      const descLower = (tool.description ?? "").toLowerCase();
      const descWords = descLower.split(/\s+/);
      const descMatch = !nameMentioned && descWords.some((dw) =>
        dw.length > 3 && expandedKeywords.has(dw),
      );

      const slugParts = localSlug.replace(/[-_]/g, " ").split(/\s+/);
      const slugMatch = !nameMentioned && !descMatch && slugParts.some((sp) =>
        sp.length > 3 && expandedKeywords.has(sp),
      );

      (nameMentioned || descMatch || slugMatch ? primary : secondary).push(tool);
    }
  }

  // Special case: delegation keywords → spawn-agent should be primary
  const DELEGATION_KEYWORDS = ["delegate", "subagent", "sub-agent", "sub agent", "spawn", "parallel", "concurrently"];
  const hasDelegation = DELEGATION_KEYWORDS.some((k) => taskLower.includes(k));
  if (hasDelegation) {
    const spawnTool = schemas.find((t) => t.name === "spawn-agent");
    if (spawnTool && !primary.includes(spawnTool)) {
      primary.push(spawnTool);
      const secIdx = secondary.indexOf(spawnTool);
      if (secIdx >= 0) secondary.splice(secIdx, 1);
    }
  }

  return { primary, secondary };
}

/** Singular form for matching: "pages" -> "page". Words of 4 chars or less stay ("news", "data"). */
function stemWord(word: string): string {
  return word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

/** The task's words, split on any non-alphanumeric run and stemmed. */
function stemmedTaskWords(taskLower: string): ReadonlySet<string> {
  return new Set(taskLower.split(/[^a-z0-9]+/).filter((w) => w.length > 0).map(stemWord));
}

/** A slug part that can mark a tool relevant on its own (not a generic verb or noun). */
const isDistinctiveSlugPart = (part: string): boolean => part.length > 3 && !GENERIC_SLUG_TOKENS.has(part);

/**
 * The local slug's words of a namespaced tool, minus any word that repeats the
 * namespace: `notion/notion-create-pages` -> `["create", "pages"]`. The
 * namespace is the server, so it says nothing about which of its tools fits.
 */
function namespacedSlugParts(name: string): readonly string[] {
  const lower = name.toLowerCase();
  const segments = lower.split("/");
  const slug = segments.pop() ?? "";
  const namespaceWords = new Set(segments.flatMap((s) => s.split(/[-_\s]+/)));
  return slug.split(/[-_\s]+/).filter((p) => p.length > 0 && !namespaceWords.has(p));
}

/**
 * Action verbs among the generic slug words. A verb the task shares with a
 * slug ("Get the prices" vs `get-users`) says what kind of call, not which
 * tool, so it only orders tools that have other evidence.
 */
const ACTION_VERB_SLUG_TOKENS = new Set([
  "list", "get", "create", "update", "delete", "add", "set", "check",
  "find", "fetch", "read", "write", "send", "push", "pull", "make", "edit",
  "open", "close", "move", "copy", "show", "view", "search", "request", "review", "reply",
]);

/**
 * Tools ranked by keyword relevance to the task, most relevant first. Score:
 * a tool {@link filterToolsByRelevance} marks primary gets 4, then each slug
 * word the task contains (namespace words excluded, plurals matched to
 * singulars, 3+ chars) adds 2, or 1 for an action verb ("create", "get").
 * A tool whose only evidence is action verbs is left out, as is a tool with
 * none. Ties keep catalog order. Deterministic, no LLM, slug words only. The
 * schema budget fills by this order so a needed large tool is never passed
 * over for small, unrelated ones.
 */
export function rankToolsByRelevance(
  taskDescription: string,
  schemas: readonly ToolSchema[],
): readonly ToolSchema[] {
  const words = stemmedTaskWords(taskDescription.toLowerCase());
  const primary = new Set(filterToolsByRelevance(taskDescription, schemas).primary);
  const score = (tool: ToolSchema): { readonly total: number; readonly verbOnly: boolean } => {
    const parts = tool.name.includes("/")
      ? namespacedSlugParts(tool.name)
      : tool.name.toLowerCase().split(/[-_\s]+/);
    const matched = parts.filter((p) => p.length >= 3 && words.has(stemWord(p)));
    const verbOnly = !primary.has(tool) && matched.every((p) => ACTION_VERB_SLUG_TOKENS.has(p));
    const total = (primary.has(tool) ? 4 : 0) + matched.reduce((n, p) => n + (ACTION_VERB_SLUG_TOKENS.has(p) ? 1 : 2), 0);
    return { total, verbOnly };
  };
  return schemas
    .map((tool, index) => ({ tool, index, ...score(tool) }))
    .filter((r) => r.total > 0 && !r.verbOnly)
    .sort((a, b) => b.total - a.total || a.index - b.index)
    .map((r) => r.tool);
}

// ── Tool Result Compression ───────────────────────────────────────────────────

export interface CompressResult {
  content: string;
  stored?: { key: string; value: string };
}

/** Simple head+tail truncation, for text with no stored copy to point to. */
export function truncateForDisplay(result: string, maxChars: number): string {
  if (result.length <= maxChars) return result;
  const half = Math.floor(maxChars / 2);
  const omitted = result.length - maxChars;
  return `${result.slice(0, half)}\n[...${omitted} chars omitted...]\n${result.slice(-half)}`;
}

const TOOL_RESULT_KEY_RE = /^_tool_result_(\d+)$/;

/**
 * Mint the next scratchpad key for a stored tool result, derived from the
 * RUN's scratchpad: one past the highest existing `_tool_result_N` key.
 *
 * Run-scoped on purpose. A process-global counter made prompts depend on how
 * many runs the process had already done (two identical runs differed once
 * the key crossed a digit boundary, e.g. `_tool_result_99` -> `_100`), which
 * broke replay determinism and drifted a long-lived server's prompts.
 * Scratchpad entries are never evicted (spill keeps the key), so max+1 stays
 * unique within the run. Callers mint and store in the same synchronous
 * callback, so concurrent tool calls cannot interleave between the two.
 * Without a scratchpad nothing is stored, so the key is only a label.
 */
export function nextToolResultKey(scratchpad?: ReadonlyMap<string, string>): string {
  let max = 0;
  if (scratchpad) {
    for (const k of scratchpad.keys()) {
      const m = TOOL_RESULT_KEY_RE.exec(k);
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return `_tool_result_${max + 1}`;
}

/** Chars of the result a notice shows, and the longest word it prints. A longer word is an id, a cursor or encoded data. */
const NOTICE_HEAD_CHARS = 500;
const NOTICE_WORD_CHARS = 32;

/** The start of `text` on one line, long words replaced by `…`. */
function noticeHead(text: string): string {
  const words = text
    .slice(0, NOTICE_HEAD_CHARS * 8)
    .replaceAll(",", ", ")
    .replaceAll("\n", " ")
    .replaceAll("\t", " ")
    .split(" ")
    .filter((w) => w.length > 0)
    .map((w) => (w.length > NOTICE_WORD_CHARS ? "…" : w));
  return words.join(" ").slice(0, NOTICE_HEAD_CHARS);
}

/**
 * The three lines that stand in for a result too large for the conversation:
 * its size and where it is saved, the call that reads it, and how it starts.
 * Names only readers in `tools`; `undefined` when none of them can read it.
 */
export function oversizeNotice(args: {
  readonly text: string;
  readonly toolName: string;
  readonly key: string;
  /** Path of the saved file, set only when the file exists. */
  readonly path?: string;
  readonly tools: ReadonlySet<string>;
}): string | undefined {
  const { text, toolName, key, path, tools } = args;
  const readers = [
    ...(path !== undefined && tools.has("file-read") ? [`file-read(${JSON.stringify({ path })})`] : []),
    ...(tools.has("recall") ? [renderRecallHint(key)] : []),
  ];
  if (readers.length === 0) return undefined;
  return [
    `[${toolName} result: ${Buffer.byteLength(text, "utf8")} bytes, too large to show here (preview only). Saved in full as ${path ?? key}.]`,
    `Read it with ${readers.join(" or ")}.`,
    `It starts: ${noticeHead(text)}`,
  ].join("\n");
}

/**
 * A result within `budget` comes back unchanged. A larger one comes back as an
 * {@link oversizeNotice} that names `recall`, with the exact text in `stored`
 * for the caller to keep under that key.
 *
 * Wave 6.2 decision (recorded, not deferred): NO per-call content scan rides
 * this choke point. Injection/PII detectors live in `@reactive-agents/
 * guardrails`, which the kernel must not import (layering), and a forked
 * kernel-side regex would create a two-detector drift class plus per-call
 * latency and web-content false-positive breakage. Tool-result containment
 * stays STRUCTURAL (trust-level quarantine blocks) with screening at the
 * boundaries: task ingress (GUARDRAIL phase) and final-answer egress (engine
 * post-arm output screen). Revisit only with a dependency-inversion seam
 * (runtime-provided scanner), not an inline fork.
 */
export function compressToolResult(
  result: string,
  toolName: string,
  budget: number,
  /** No effect since 0.25: a result is shown whole or not at all. */
  _previewItems?: number,
  /** The run's scratchpad; the stored-result key is minted from it (see `nextToolResultKey`). */
  scratchpad?: ReadonlyMap<string, string>,
): CompressResult {
  // discover-tools lists exact tool names, one per line, and is meant to be
  // read whole: with the tail cut off, a model never found its tool.
  if (toolName === "discover-tools" || result.length <= budget) return { content: result };
  const key = nextToolResultKey(scratchpad);
  const notice = oversizeNotice({ text: result, toolName, key, tools: new Set(["recall"]) });
  return { content: notice ?? result, stored: { key, value: result } };
}

/**
 * Computes the novelty ratio of new text vs accumulated prior content.
 * Returns 0.0 (entirely duplicate) to 1.0 (entirely new).
 * Uses word-token overlap on words ≥4 chars — cheap, no LLM call needed.
 */
export function computeNoveltyRatio(newText: string, priorText: string): number {
  const tokenize = (t: string): Set<string> =>
    new Set((t.toLowerCase().match(/\b[a-z]{4,}\b/g) ?? []));
  const newTokens = tokenize(newText);
  const priorTokens = tokenize(priorText);
  if (newTokens.size === 0) return 0;
  const novelCount = [...newTokens].filter((t) => !priorTokens.has(t)).length;
  return novelCount / newTokens.size;
}

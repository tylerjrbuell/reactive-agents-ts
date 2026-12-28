/**
 * kernel/utils/tool-formatting.ts — Tool schema formatting, tool-relevance
 * filtering, tool-result compression (preview + scratchpad storage), and
 * novelty-ratio computation.
 *
 * Extracted from tool-utils.ts. All functions are pure (no Effect dependencies).
 */

import type { ShellCommandPolicy, ToolParameter } from "@reactive-agents/tools";
import { HEADER_OVERHEAD, guidanceCap, isGuidanceKey, renderRecordEnvelopePreview } from "./envelope-preview.js";
import { orderObjectPreviewEntries } from "./object-preview.js";
import {
  LEGACY_OBSERVATION_CAP_CHARS,
  unwrapStructuredEnvelope,
  type ObservationFidelitySignal,
} from "./structured-envelope.js";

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

/** Words that mark a sentence as a constraint on a parameter's value. */
const VALUE_CONSTRAINT_RE =
  /\b(one of|must be|allowed values?|valid values?|accepted values?|possible values?|either)\b/i;

function sentencesOf(text: string): readonly string[] {
  return text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length > 0);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True for a tool-description sentence that constrains a named parameter's value. */
function isToolConstraintSentence(tool: ToolSchema): (sentence: string) => boolean {
  const namePatterns = tool.parameters
    .filter((p) => p.name.length > 0)
    .map((p) => new RegExp(`\\b${escapeRegExp(p.name)}\\b`));
  return (s) => VALUE_CONSTRAINT_RE.test(s) && namePatterns.some((re) => re.test(s));
}

/**
 * The call-critical part of a tool's prose: description sentences that
 * constrain a parameter's value ("type is one of url, referrer, ..."). A
 * tool-level sentence must name a parameter; a parameter's own sentence is
 * prefixed with the parameter name. Empty when no sentence qualifies.
 * Ablation 2026-11-10: the local profile cleared every description and mimo
 * never saw the valid `type` values of `get_metrics`.
 */
export function callConstraintNote(tool: ToolSchema): string {
  const fromTool = sentencesOf(tool.description ?? "").filter(isToolConstraintSentence(tool));
  const fromParams = tool.parameters.flatMap((p) =>
    sentencesOf(p.description ?? "")
      .filter((s) => VALUE_CONSTRAINT_RE.test(s))
      .map((s) => `${p.name}: ${s}`),
  );
  return [...fromTool, ...fromParams].join(" ");
}

/**
 * How much of a tool's description prose a trimmed listing keeps:
 * - `"none"`: no prose (compact profiles, `compactCallConstraints` off).
 * - `"constraints"`: only {@link callConstraintNote} (compact profiles with
 *   `harness.compactCallConstraints`).
 * - `"summary"`: the first sentence plus every sentence that constrains a
 *   named parameter's value. Used for a hidden tool the tool index promotes
 *   onto the wire. A parameter's own prose is not repeated: it ships in the
 *   parameter schema on full-detail profiles.
 */
export type CompactDescriptionMode = "none" | "constraints" | "summary";

/**
 * The ONE description trimmer for tool listings: the visible compact path
 * (prompt reference, driver listing, wire schema) and the tool-index
 * promotion path both call it. Why one (ablation 2026-11-10): the promotion
 * path kept only the first sentence, so `umami_get_metrics` lost "type is
 * one of url, referrer, ..." whenever it was hidden, and mimo sent an invalid
 * `type` in 8 of 8 runs.
 */
export function compactToolDescription(tool: ToolSchema, mode: CompactDescriptionMode): string {
  if (mode === "none") return "";
  if (mode === "constraints") return callConstraintNote(tool);
  const isConstraint = isToolConstraintSentence(tool);
  return sentencesOf(tool.description ?? "")
    .filter((s, i) => i === 0 || isConstraint(s))
    .join(" ");
}

/**
 * Compact tool format — name and param types, no description prose. ~15
 * tokens per tool. With `callConstraints` (`harness.compactCallConstraints`)
 * call-critical facts stay: an enum parameter lists its values (`a|b|c`) in
 * place of the type, and the value-constraint sentences
 * ({@link compactToolDescription} `"constraints"`) follow the signature.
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
  /**
   * The `recall` call that returns what the preview left out, derived from the
   * stored value's shape (next line, next array item, or the whole entry).
   * Present only when the preview is partial. The native function-calling path
   * strips the verbose hints from `content` and keeps this one line, so a cut
   * result always names a way to the rest (trace 01M94N20KBZXPEPF9SWPAXRF0A).
   */
  continuation?: string;
  /**
   * Set when sections must stay last (a shell result's stderr and exit code):
   * the caller passes the text it would show, its own lines included, and shows
   * the return value instead.
   */
  finish?: (shown: string) => string;
  /**
   * Set when observation fidelity preserved or unwrapped an observation
   * (`bounded-read-passthrough`, `envelope-unwrapped`, or `tier-budget-preserved`).
   */
  fidelity?: ObservationFidelitySignal;
}

/**
 * Simple head+tail truncation for when structured compression is not available.
 */
export function truncateForDisplay(result: string, maxChars: number): string {
  if (result.length <= maxChars) return result;
  const half = Math.floor(maxChars / 2);
  const omitted = result.length - maxChars;
  return `${result.slice(0, half)}\n[...${omitted} chars omitted...]\n${result.slice(-half)}`;
}

/** A strict-JSON `recall` read of stored entry `key` with `params` (gate-matched). */
const recallCall = (key: string, params: Record<string, unknown>): string =>
  `recall(${JSON.stringify({ key, ...params })})`;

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

/** Rough chars-per-token ratio used to turn a token window into a char budget. */
const CHARS_PER_TOKEN = 4;
/** Share of the context window one `recall` read may fill. */
const RECALL_WINDOW_SHARE = 0.25;
/** Window assumed when the profile carries none (matches the tier profiles' 32K floor). */
const DEFAULT_WINDOW_TOKENS = 32_768;

/**
 * The compression budget for one tool result. A `recall` read is the model
 * asking for stored evidence back: compressing it with the ordinary per-result
 * budget re-stored it as a new `_tool_result_N` preview, so compacted data never
 * returned (owner trace 01M7SZPWPNY8: `recall(_tool_result_1, full: true)` came
 * back as "[recall result — compressed preview]"). It gets a budget bounded by
 * the context window instead (a quarter of it); every other tool keeps `budget`.
 */
export function toolResultBudget(toolName: string, budget: number, windowTokens?: number): number {
  if (toolName !== "recall") return budget;
  const window = windowTokens !== undefined && windowTokens > 0 ? windowTokens : DEFAULT_WINDOW_TOKENS;
  return Math.max(budget, Math.floor(window * CHARS_PER_TOKEN * RECALL_WINDOW_SHARE));
}

/** Replace blind truncation with structured preview + optional scratchpad storage.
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
  previewItems: number,
  /** The run's scratchpad; the stored-result key is minted from it (see `nextToolResultKey`). */
  scratchpad?: ReadonlyMap<string, string>,
): CompressResult {
  // discover-tools exemption (2026-08-19 — root-caused via a live trace, see
  // wiki/Planning/Implementation-Plans/2026-08-19-lightweight-tool-index-progressive-disclosure.md
  // §6e root cause 2). discover-tools' "honest exhaustion" branch
  // (discover-tools.ts) deliberately dumps the COMPLETE tool catalog so the
  // model has ground truth instead of assuming a hidden tool exists — that
  // is the entire point of the design, stated in its own 2026-08-06 fix
  // comment. The generic preview-compressor below truncated that dump right
  // back down to `previewItems` lines (frontier tier: 3) + a "...N more
  // lines" marker, silently defeating the guarantee: confirmed live, a model
  // whose target tool was in the truncated tail never saw it, never called
  // recall() to retrieve the rest, and answered "I don't have access" with
  // the correct tool sitting uncompressed two lines further down in
  // storage. discover-tools' own output is already terse (one line per
  // tool, formatToolLine) — it is the wrong shape for a "preview + recall"
  // treatment designed for noisy CLI/JSON payloads, not a curated listing
  // meant to be read whole.
  if (toolName === "discover-tools") return { content: result };

  const unwrapped = unwrapStructuredEnvelope(
    result,
    toolName,
    budget,
    previewItems,
    () => nextToolResultKey(scratchpad),
    previewPlainText,
  );
  if (unwrapped !== undefined) return unwrapped;

  if (result.length <= budget) {
    if (result.length > LEGACY_OBSERVATION_CAP_CHARS && budget > LEGACY_OBSERVATION_CAP_CHARS) {
      return {
        content: result,
        fidelity: {
          cause: "tier-budget-preserved",
          reason: `preserved ${result.length}-char observation within widened tier budget (${budget} chars)`,
        },
      };
    }
    return { content: result };
  }

  const key = nextToolResultKey(scratchpad);

  // Try JSON first
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(result);
    } catch {
      // NDJSON fallback — `gh ... --jq '.[] | {...}'` and similar CLI filters
      // emit one JSON value per line rather than a single top-level array.
      // Recognize it as equivalent to an array so listing tasks ("last N
      // commits") get the same full-render/recall-hint treatment a real
      // array gets, instead of falling through to the blind plain-text line
      // preview below, which has no concept of "N items, M shown" (root
      // cause of a live run losing 21 of 25 requested commits, 2026-07-30).
      const lines = result.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
      if (lines.length < 2) throw new SyntaxError("not JSON and not NDJSON");
      parsed = lines.map((l) => JSON.parse(l));
    }

    // CLI-tool-result envelope unwrap — gh-cli wraps its payload as `{command,
    // stdout, stderr, exitCode, ...}`; docker-execute and code-execute wrap
    // theirs as `{executed, output, exitCode, ...}` (no `stdout` field — verified
    // against docker-execution.ts / code-execution.ts, which never emit `stdout`;
    // this branch previously checked `stdout` only, so it silently never fired
    // for either tool). Compressing the OUTER envelope treats the actual data a
    // task asked for as one opaque string field (sliced to 80 chars by the
    // generic object-branch below); the array/object detectors never see it.
    // Recurse on the payload alone — dropping the wrapper's fixed overhead
    // (command text, stderr, escaping) from the budget check also means many
    // payloads that fit once unwrapped get shown in full with no STORED/recall
    // dance at all.
    {
      const record = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
      const payloadField =
        record && typeof record.stdout === "string" ? "stdout" :
        record && typeof record.output === "string" ? "output" :
        undefined;
      if (
        record &&
        payloadField &&
        ("command" in record || "exitCode" in record)
      ) {
        const payload = record[payloadField] as string;
        const command = typeof record.command === "string" ? record.command : undefined;
        const exitCode = typeof record.exitCode === "number" ? record.exitCode : undefined;
        const inner = compressToolResult(payload, toolName, budget, previewItems, scratchpad);
        const prefix =
          `[${toolName}${command ? `: ${command}` : ""}` +
          `${exitCode !== undefined ? ` (exit ${exitCode})` : ""}]\n`;
        return {
          content: prefix + inner.content,
          stored: inner.stored,
          ...(inner.continuation !== undefined ? { continuation: inner.continuation } : {}),
          ...(inner.fidelity !== undefined ? { fidelity: inner.fidelity } : {}),
        };
      }
    }

    if (Array.isArray(parsed)) {
      const looksLikeGitHubCommitArray = (value: unknown): value is Array<Record<string, unknown>> => {
        if (!Array.isArray(value) || value.length === 0) return false;
        const first = value[0];
        if (!first || typeof first !== "object") return false;
        const commit = (first as Record<string, unknown>).commit;
        if (!commit || typeof commit !== "object") return false;
        const author = (commit as Record<string, unknown>).author;
        const message = (commit as Record<string, unknown>).message;
        const date =
          author && typeof author === "object"
            ? (author as Record<string, unknown>).date
            : undefined;
        return typeof message === "string" && typeof date === "string";
      };

      if (looksLikeGitHubCommitArray(parsed)) {
        const renderCommit = (item: Record<string, unknown>, i: number): string => {
          const commit = item.commit as Record<string, unknown>;
          const authorObj = commit.author as Record<string, unknown>;
          const rawMessage = String(commit.message ?? "");
          const message = rawMessage
            .split("\n")[0]
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 140);
          const author = String(authorObj.name ?? "").trim();
          const date = String(authorObj.date ?? "").trim();
          const shaShort = String(item.sha ?? "").slice(0, 7);
          return `  [${i}] sha=${shaShort} | message=${message} | author=${author} | date=${date}`;
        };

        // Try-fit: if every commit fits at title-detail level within budget,
        // show all of them. Listing tasks ("last N commits") fabricate the
        // hidden tail when only `previewItems` are visible — the model has
        // a real recall path but rarely uses it. Showing the full list when
        // it fits is the structural fix.
        const allItems = parsed.map((it, i) => renderCommit(it, i)).join("\n");
        const showAll = allItems.length + HEADER_OVERHEAD <= budget;

        if (showAll) {
          const content =
            `[STORED: ${key} | ${toolName}]\n` +
            `Type: Array(${parsed.length}) | Schema: commit.message, commit.author.name, commit.author.date, sha (7-char short)\n` +
            `All ${parsed.length} commits:\n` +
            allItems +
            `\n  ✓ Preview is complete (all ${parsed.length} commits shown — only call recall if extra raw fields are needed).`;
          return { content, stored: { key, value: result } };
        }

        const items = parsed
          .slice(0, previewItems)
          .map((it, i) => renderCommit(it as Record<string, unknown>, i))
          .join("\n");
        const shownCount = Math.min(previewItems, parsed.length);
        const remaining = parsed.length - shownCount;
        const moreStr = `\n  ...${remaining} more`;
        const coverageHint =
          `\n  — full data is stored. Use ${recallCall(key, { arrayStart: shownCount, arrayCount: remaining })} for remaining commits.`;
        const content =
          `[STORED: ${key} | ${toolName}]\n` +
          `Type: Array(${parsed.length}) | Schema: commit.message, commit.author.name, commit.author.date, sha (7-char short)\n` +
          `Preview (first ${shownCount} of ${parsed.length}):\n` +
          items +
          moreStr +
          coverageHint;

        return {
          content,
          stored: { key, value: result },
          continuation: recallCall(key, { arrayStart: shownCount, arrayCount: remaining }),
        };
      }

      // Schema: inspect first item keys, flatten one level of nesting
      const first = parsed[0] as Record<string, unknown> | undefined;
      const schema = first
        ? Object.entries(first)
            .flatMap(([k, v]) =>
              v !== null && typeof v === "object" && !Array.isArray(v)
                ? Object.keys(v as object).map((sub) => `${k}.${sub}`)
                : [k],
            )
            .slice(0, 8)
            .join(", ")
        : "unknown";

      const renderRecord = (item: Record<string, unknown>, i: number): string => {
        // Render up to 6 fields. Lifted from 4 — schema header advertises 6+
        // typical fields but the model only saw the first 4 (e.g. HN posts:
        // id/title/score/by — missing descendants/url). Filter tasks ("top N
        // by COMMENTS") fail because the criterion field is invisible.
        // Numeric fields (scores, counts, ids) are short so the budget impact
        // is modest; try-fit still falls back to previewItems when total grows.
        const pairs = Object.entries(item)
          .slice(0, 6)
          .map(([k, v]) => {
            const val =
              v !== null && typeof v === "object"
                ? Object.values(v as object)
                    .filter((x) => typeof x === "string")
                    .map(String)[0] ?? "{...}"
                : // URL-like fields get tighter truncation — 30 chars is enough
                // to identify the domain; full URL adds 50 chars per row with
                // little selection-criterion value.
                /^https?:\/\//.test(String(v))
                ? String(v).slice(0, 30) + (String(v).length > 30 ? "..." : "")
                : String(v).slice(0, 60);
            return `${k}=${val}`;
          })
          .join("  ");
        return `  [${i}] ${pairs}`;
      };

      // Try-fit: full coverage at row-summary detail wins over a partial
      // preview when it fits the budget. Listing tasks ("top N", "all X")
      // fabricate hidden rows when only `previewItems` are visible — the
      // model has a recall path but rarely uses it. Showing the full list
      // when it fits eliminates the fabrication surface entirely.
      const allItems = (parsed as Array<Record<string, unknown>>)
        .map((it, i) => renderRecord(it, i))
        .join("\n");
      const showAll = allItems.length + HEADER_OVERHEAD <= budget;

      if (showAll) {
        const content =
          `[STORED: ${key} | ${toolName}]\n` +
          `Type: Array(${parsed.length}) | Schema: ${schema}\n` +
          `All ${parsed.length} items:\n` +
          allItems +
          `\n  ✓ Preview is complete (all ${parsed.length} items shown — only call recall if extra raw fields are needed).`;
        return { content, stored: { key, value: result } };
      }

      const items = (parsed as Array<Record<string, unknown>>)
        .slice(0, previewItems)
        .map((it, i) => renderRecord(it, i))
        .join("\n");
      const shownCount = Math.min(previewItems, parsed.length);
      const remaining = parsed.length - shownCount;
      const moreStr = `\n  ...${remaining} more`;
      const coverageHint = remaining <= 2
        ? `\n  ✓ Preview covers nearly all items — you can use this data directly.`
        : `\n  — full data is stored. Use segmented recall if needed: ${recallCall(key, { arrayStart: shownCount, arrayCount: remaining })} or ${recallCall(key, { start: 0, maxChars: 1200 })}.`;
      const content =
        `[STORED: ${key} | ${toolName}]\n` +
        `Type: Array(${parsed.length}) | Schema: ${schema}\n` +
        `Preview (first ${shownCount} of ${parsed.length}):\n` +
        items +
        moreStr +
        coverageHint;

      return {
        content,
        stored: { key, value: result },
        continuation: recallCall(key, { arrayStart: shownCount, arrayCount: remaining }),
      };
    }

    // JSON object
    if (typeof parsed === "object" && parsed !== null) {
      // An envelope around a list of records (find, web-search, gh api search,
      // HTTP APIs) previews the records, not `Array(n)` — see envelope-preview.ts.
      const envelopePreview = renderRecordEnvelopePreview(parsed, key, toolName, budget, previewItems);
      if (envelopePreview !== undefined) {
        const isComplete = envelopePreview.includes("✓ Preview is complete");
        return {
          content: envelopePreview,
          stored: { key, value: result },
          ...(isComplete ? {} : { continuation: recallCall(key, { full: true }) }),
        };
      }

      // Budget-scaled key count + per-value slice length — previously a fixed
      // 8 keys x 80 chars regardless of `budget`, so a fetched http-get page
      // (one giant `body` string) rendered byte-identical output at every
      // model tier (600-char local tier vs 4000-char frontier tier measured
      // live 2026-09-03, see wiki/Research/Harness-Reports). `budget` is the
      // one knob a caller has to widen an object preview; it must move the
      // output.
      const totalKeys = Object.keys(parsed as object).length;
      const available = Math.max(0, budget - HEADER_OVERHEAD);
      // When keys would be hidden: noise keys (`*_url`, `node_id`, ...) dropped,
      // salient keys first — see object-preview.ts.
      const { entries: ordered, omitted } = orderObjectPreviewEntries(
        parsed as Record<string, unknown>,
        Math.max(4, Math.floor(available / 40)),
      );
      const maxKeysShown = Math.max(4, Math.min(ordered.length, Math.floor(available / 40)));
      const valueSliceLen = Math.max(40, Math.min(200, Math.floor(available / Math.max(maxKeysShown, 1)) - 6));

      const entries = ordered
        .slice(0, maxKeysShown)
        .map(([k, v]) => {
          const val =
            v === null
              ? "null"
              : Array.isArray(v)
                ? `Array(${v.length})`
                : typeof v === "object"
                  ? `{${Object.keys(v as object).slice(0, 3).join(", ")}}`
                  : String(v).slice(0, isGuidanceKey(k) ? guidanceCap(available) : valueSliceLen);
          return `  ${k}: ${val}`;
        })
        .join("\n");
      const content =
        `[STORED: ${key} | ${toolName}]\n` +
        `Type: Object(${totalKeys} keys)\n` +
        entries +
        (omitted > 0 ? `\n  (${omitted} url/id fields omitted)` : "") +
        `\n  — full object is stored. Use ${recallCall(key, { start: 0, maxChars: 1200 })}, ${recallCall(key, { query: "keyword" })}, or | transform: for focused extraction.`;

      return { content, stored: { key, value: result }, continuation: recallCall(key, { full: true }) };
    }
  } catch {
    // Not JSON — plain text preview
  }

  return { ...previewPlainText(result, toolName, key, previewItems), stored: { key, value: result } };
}

/**
 * The line preview of plain text stored under `key`: skips leading box-drawing
 * banners (common in CLIs) and shows at most `previewItems` lines, fewer when
 * they would pass `maxChars` (one line always shows).
 */
export function previewPlainText(
  text: string,
  toolName: string,
  key: string,
  previewItems: number,
  maxChars = Number.POSITIVE_INFINITY,
): { readonly content: string; readonly continuation: string } {
  const lines = text.split("\n");
  const { previewStart, previewText, shownLineCount, bannerLinesSkipped } = buildPlainTextToolPreview(
    lines,
    previewItems,
    maxChars,
  );
  const remaining = lines.length - previewStart - shownLineCount;
  const bannerNote =
    bannerLinesSkipped > 0
      ? `(${bannerLinesSkipped} decorative/banner line(s) omitted from preview — substantive text is in storage)\n`
      : "";
  const moreStr = remaining > 0 ? `\n  ...${remaining} more lines` : "";
  const content =
    `[STORED: ${key} | ${toolName}]\n` +
    bannerNote +
    previewText +
    moreStr +
    `\n  — full text is stored. For terminal/CLI output use ${recallCall(key, { full: true })} first; ` +
    `or segmented ${recallCall(key, { lineStart: previewStart + shownLineCount, lineCount: 40 })} or ${recallCall(key, { start: 0, maxChars: 1200 })}.`;

  // The next unseen line; a preview that skipped no line count (one long line) reads the whole entry.
  const continuation =
    remaining > 0
      ? recallCall(key, { lineStart: previewStart + shownLineCount, lineCount: 40 })
      : recallCall(key, { full: true });
  return { content, continuation };
}

/** Box-drawing and block characters used in CLI banners / tables */
const BANNER_CHAR_RE = /[\u2500-\u257F\u2550-\u256C]/g;

function isMostlyBannerLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return true;
  const nonSpace = trimmed.replace(/\s/g, "");
  if (nonSpace.length === 0) return true;
  const boxMatches = trimmed.match(BANNER_CHAR_RE)?.length ?? 0;
  if (boxMatches / nonSpace.length >= 0.35) return true;
  if (/^[-=─━_|/\\*\s]{4,}$/.test(trimmed)) return true;
  return false;
}

/**
 * Pick a preview window for large plain-text tool output so previews skip
 * leading ASCII art / box-drawing banners without dropping substantive content.
 */
function buildPlainTextToolPreview(
  lines: readonly string[],
  previewItems: number,
  maxChars: number,
): { previewStart: number; previewText: string; shownLineCount: number; bannerLinesSkipped: number } {
  let previewStart = 0;
  while (previewStart < lines.length && isMostlyBannerLine(lines[previewStart]!)) {
    previewStart++;
  }
  const shown: string[] = [];
  let used = 0;
  for (const l of lines.slice(previewStart, previewStart + previewItems)) {
    const line = l.length > 300 ? `${l.slice(0, 300)}…` : l;
    used += line.length + 1;
    if (shown.length > 0 && used > maxChars) break;
    shown.push(line);
  }
  return { previewStart, previewText: shown.join("\n"), shownLineCount: shown.length, bannerLinesSkipped: previewStart };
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

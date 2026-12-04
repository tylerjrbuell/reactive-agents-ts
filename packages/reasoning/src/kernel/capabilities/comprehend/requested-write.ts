/**
 * Comprehend capability: which write tool a change request names, and which
 * read tools it needs to find its target.
 *
 * Tool schema allocator A/B (wiki/Research/Harness-Reports/2026-12-01-tool-schema-allocator-ablation.md,
 * F1 and F4). The task "find the Notion page titled 'Portfolio Q4' and update
 * that page" shipped `delete-pages`, `move-pages`, `duplicate-page` and five
 * `list-*` tools on turn 1 (each shares the noun "page") and left
 * `notion-search` and `notion-fetch` as index lines: "find" is neither
 * "search" nor "fetch". The model then created a page instead of updating one,
 * and the run ended success (csf-update 10/10 -> 0/10 on gpt-4o-mini).
 *
 * Two readers, one rule:
 *   - the allocator ranks the requested write tool and its server's general
 *     read tools first, and ranks write tools the task did not ask for after
 *     the read tools (`kernel/capabilities/reason/tool-surface.ts`);
 *   - the open-work predicate keeps the requested change open until the write
 *     tool the request names has succeeded; no other write closes it, not even
 *     one of the same verb group on a different object
 *     (`kernel/loop/open-work.ts`).
 *
 * Effects come from the tool's declaration first (`effect`,
 * `mutatesExternalState`). Undeclared tools (most MCP catalogs: the
 * read-only hint is untrusted by default) fall back to the verb in the tool's
 * own name, from a fixed English verb vocabulary. No tool names are listed
 * here. Pure, deterministic, no LLM.
 */
import { tokenizeToolName } from "@reactive-agents/tools";

/** The fields of a tool schema this module reads. */
export interface ToolEffectFacts {
  readonly name: string;
  readonly effect?: "read" | "write" | "unknown";
  readonly mutatesExternalState?: boolean;
}

/** A tool's effect: declared, else read from the verb in its name; `unknown` when neither says. */
export type ToolEffectClass = "read" | "write" | "unknown";

/** Verbs whose tools only read. */
const READ_VERBS: ReadonlySet<string> = new Set([
  "search", "find", "fetch", "get", "list", "read", "query", "lookup", "retrieve", "view", "show", "browse",
]);

/**
 * Write verbs grouped by the change they make. A request verb matches a tool
 * verb of the same group ("add a comment" names `create-comment`).
 */
const WRITE_VERB_GROUPS: Readonly<Record<string, readonly string[]>> = {
  create: ["create", "add", "new", "make", "write", "insert", "append", "save", "file", "submit", "publish", "upload"],
  update: ["update", "edit", "modify", "change", "patch", "replace", "rename", "fix", "apply"],
  relocate: ["move", "copy", "duplicate", "restore"],
  delete: ["delete", "remove", "archive", "trash", "erase"],
  send: ["send", "post", "email", "message", "notify", "reply"],
};

const WRITE_GROUP_OF: ReadonlyMap<string, string> = new Map(
  Object.entries(WRITE_VERB_GROUPS).flatMap(([group, verbs]) => verbs.map((v) => [v, group] as const)),
);

const isVerb = (word: string): boolean => READ_VERBS.has(word) || WRITE_GROUP_OF.has(word);

/** Singular for matching ("pages" -> "page"); short words stay. */
const stem = (word: string): string => (word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word);

/** A tool name split into its server namespace, its first verb and its object words. */
interface ToolNameParts {
  /** The MCP server prefix (`notion` of `notion/notion-search`); undefined for the agent's own tools. */
  readonly namespace?: string;
  /** The first known verb in the name, if any. */
  readonly verb?: string;
  /** The other words (namespace words removed, 3+ chars), stemmed. */
  readonly objects: readonly string[];
}

function nameParts(name: string): ToolNameParts {
  const segments = name.toLowerCase().split("/");
  const local = segments.pop() ?? "";
  const namespace = segments.length > 0 ? segments.join("/") : undefined;
  const namespaceWords = new Set(segments.flatMap((s) => tokenizeToolName(s)));
  const words = tokenizeToolName(local).filter((w) => !namespaceWords.has(w));
  const verb = words.find(isVerb);
  const objects = words.filter((w) => w !== verb && w.length >= 3 && !isVerb(w)).map(stem);
  return { ...(namespace !== undefined ? { namespace } : {}), ...(verb !== undefined ? { verb } : {}), objects };
}

/** The tool's effect: its declaration, else the verb in its name. */
export function toolEffectClass(ts: ToolEffectFacts): ToolEffectClass {
  if (ts.effect === "read" || ts.mutatesExternalState === false) return "read";
  if (ts.effect === "write" || ts.mutatesExternalState === true) return "write";
  const { verb } = nameParts(ts.name);
  if (verb === undefined) return "unknown";
  return READ_VERBS.has(verb) ? "read" : "write";
}

/**
 * The verb group of a write tool's name (`create`, `update`, `delete`, ...), or
 * undefined when its name carries no write verb. Pure, name-only.
 */
export function writeVerbGroupOfTool(name: string): string | undefined {
  const verb = nameParts(name).verb;
  return verb === undefined ? undefined : WRITE_GROUP_OF.get(verb);
}

/**
 * The write tools a change request names: tools whose effect is not `read`,
 * whose verb is in the same group as the request's leading verb, and one of
 * whose object words the request mentions ("update that page" names
 * `update-page`, not `create-pages`; "add a comment to it" names
 * `create-comment`). `request` is core's `requestedChange` text, which starts
 * at the verb. Empty when the request names no tool this way.
 */
export function requestedWriteTools<T extends ToolEffectFacts>(request: string, tools: readonly T[]): readonly T[] {
  const words = request.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 0);
  const group = WRITE_GROUP_OF.get(words[0] ?? "");
  if (group === undefined) return [];
  const mentioned = new Set(words.map(stem));
  return tools.filter((ts) => {
    if (toolEffectClass(ts) === "read") return false;
    const parts = nameParts(ts.name);
    return parts.verb !== undefined && WRITE_GROUP_OF.get(parts.verb) === group && parts.objects.some((o) => mentioned.has(o));
  });
}

/**
 * Of the `writes` a request names, the ones that make the change itself: those
 * whose object word the request mentions FIRST. "Add a comment to issue 12"
 * names both `create-comment` and `create-issue` (it mentions "issue" too), but
 * the thing to add is the comment: only `create-comment` closes it, so a created
 * issue is not a completed request. Falls back to all `writes` when no object
 * word can be ordered. Pure.
 */
export function primaryWriteTools<T extends ToolEffectFacts>(request: string, writes: readonly T[]): readonly T[] {
  if (writes.length < 2) return writes;
  const words = request.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 0).map(stem);
  const objectsOf = writes.map((ts) => nameParts(ts.name).objects);
  for (const w of words) {
    const hit = writes.filter((_, i) => objectsOf[i]!.includes(w));
    if (hit.length > 0) return hit;
  }
  return writes;
}

/**
 * The general read tools of the servers the `writes` come from: read tools of
 * the same namespace whose name is only a verb (`notion-search`,
 * `notion-fetch`). They find and open the record a write targets. Tools of the
 * agent's own (no namespace) are pinned anyway and are not listed.
 */
export function lookupTools<T extends ToolEffectFacts>(writes: readonly ToolEffectFacts[], tools: readonly T[]): readonly T[] {
  const namespaces = new Set(writes.flatMap((w) => {
    const ns = nameParts(w.name).namespace;
    return ns === undefined ? [] : [ns];
  }));
  if (namespaces.size === 0) return [];
  return tools.filter((ts) => {
    const parts = nameParts(ts.name);
    return parts.namespace !== undefined && namespaces.has(parts.namespace) && parts.objects.length === 0 && toolEffectClass(ts) === "read";
  });
}

/**
 * The relevance order for a run whose task asks for a change: the requested
 * write tools, then their servers' lookup tools, then the rest of `ranked`
 * with write tools the task did not ask for moved after every other tool.
 * `ranked` order is kept within each group.
 */
export function rankForRequestedChange<T extends ToolEffectFacts>(
  ranked: readonly T[],
  requested: readonly T[],
  lookups: readonly T[],
): readonly T[] {
  const first = [...requested, ...lookups];
  const firstNames = new Set(first.map((ts) => ts.name));
  const rest = ranked.filter((ts) => !firstNames.has(ts.name));
  const unasked = rest.filter((ts) => toolEffectClass(ts) === "write");
  return [...first, ...rest.filter((ts) => toolEffectClass(ts) !== "write"), ...unasked];
}

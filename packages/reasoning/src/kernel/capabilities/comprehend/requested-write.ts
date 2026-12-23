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
 * Live Cortex run 01M929DR (2026-12-05, "Now add bonk to the report and
 * database"): the word "database" named `create-database`, the owed pin
 * shipped it alone, and the run ended in a discover-tools loop. A word after a
 * destination word ("to", "into", "in", ...) names where the change lands; the
 * write that targets it is found by its parameter keys (`parent.database_id`).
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
  readonly effect?: "read" | "write" | "destructive" | "unknown";
  readonly mutatesExternalState?: boolean;
  /** The tool's parameters; their keys (nested JSON Schema keys included) say which records it targets. */
  readonly parameters?: readonly {
    readonly name: string;
    readonly jsonSchema?: Readonly<Record<string, unknown>>;
    readonly items?: { readonly properties?: Readonly<Record<string, unknown>> };
  }[];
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
  if (ts.effect === "write" || ts.effect === "destructive" || ts.mutatesExternalState === true) return "write";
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
 * Words that introduce where a change lands: in "add bonk to the report and
 * database" the words after "to" name the records the change goes into, not
 * the thing made (trace 01M929DR: "database" named `create-database`).
 */
const DESTINATION_WORDS: ReadonlySet<string> = new Set(["to", "into", "onto", "in", "inside", "within", "on", "under"]);

/**
 * Words that say a destination does not exist yet: "save the summary in a new
 * page" makes the page, so the request does not split and `create-page` stays
 * named by its object word.
 */
const NEW_DESTINATION_WORDS: ReadonlySet<string> = new Set(["new", "fresh", "another", "blank"]);

/** Deepest JSON Schema nesting read for parameter keys. */
const MAX_SCHEMA_DEPTH = 6;

/** Every property key in a JSON Schema value (nested objects, `anyOf`/`oneOf`/`allOf`, array `items`). */
function schemaKeys(node: unknown, depth: number, out: Set<string>): void {
  if (depth > MAX_SCHEMA_DEPTH || node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const n of node) schemaKeys(n, depth + 1, out);
    return;
  }
  const record = node as Readonly<Record<string, unknown>>;
  const props = record["properties"];
  if (props !== null && typeof props === "object" && !Array.isArray(props)) {
    for (const [key, value] of Object.entries(props)) {
      out.add(key);
      schemaKeys(value, depth + 1, out);
    }
  }
  for (const k of ["anyOf", "oneOf", "allOf", "items"]) schemaKeys(record[k], depth + 1, out);
}

/** The words of a tool's parameter keys, nested keys included (`parent.database_id` -> parent, database, id), stemmed. */
function parameterWords(ts: ToolEffectFacts): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const p of ts.parameters ?? []) {
    keys.add(p.name);
    schemaKeys(p.jsonSchema, 0, keys);
    schemaKeys(p.items, 0, keys);
  }
  return new Set([...keys].flatMap((k) => tokenizeToolName(k)).map(stem));
}

/**
 * The write tools a change request names. The request (core's
 * `requestedChange` text, which starts at the verb) splits at its first
 * destination word into the thing made and the records it goes into, unless
 * the destination is new ("in a new page": no split, the page is made). A tool
 * is named when its effect is not `read`, its verb is in the same group as the
 * request's leading verb, and either:
 *   - one of its name's object words is the thing made ("update that page"
 *     names `update-page`, not `create-pages`; "add a comment to issue 12"
 *     names `create-comment`, not `create-issue`); or, when no tool is named
 *     that way,
 *   - one of its parameter keys names a record the change goes into ("add bonk
 *     to the database" names the create whose `parent.database_id` targets a
 *     database, never `create-database`: a tool that makes the destination is
 *     not the change).
 * Empty when the request names no tool this way. Pure, schema-only.
 */
const FILE_PATH_IN_REQUEST =
  /(?:[\w.-]+\/[\w./-]+)|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|c|h|cpp|hpp|cs|swift|kt|md|json|ya?ml|toml|txt|csv|html|css|sh|sql)\b/i;

export function requestedWriteTools<T extends ToolEffectFacts>(request: string, tools: readonly T[]): readonly T[] {
  const words = request.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 0);
  const group = WRITE_GROUP_OF.get(words[0] ?? "");
  if (group === undefined) return [];
  const at = words.findIndex((w, i) => i > 0 && DESTINATION_WORDS.has(w));
  // A new destination is part of the thing made: no split.
  const cut = at >= 0 && words.slice(at + 1).some((w) => NEW_DESTINATION_WORDS.has(w)) ? -1 : at;
  const made = new Set((cut < 0 ? words : words.slice(0, cut)).map(stem));
  const into = new Set((cut < 0 ? [] : words.slice(cut + 1)).filter((w) => w.length >= 3 && !isVerb(w)).map(stem));
  const writes = tools.filter((ts) => {
    if (toolEffectClass(ts) === "read") return false;
    const verb = nameParts(ts.name).verb;
    return verb !== undefined && WRITE_GROUP_OF.get(verb) === group;
  });
  const byName = writes.filter((ts) => nameParts(ts.name).objects.some((o) => made.has(o)));
  if (byName.length > 0) return byName;
  if ((group === "update" || group === "create") && FILE_PATH_IN_REQUEST.test(request)) {
    const fileWrites = tools.filter((ts) => {
      if (toolEffectClass(ts) === "read") return false;
      const local = ts.name.toLowerCase().split("/").pop() ?? "";
      const tokens = tokenizeToolName(local);
      if (!tokens.includes("file") && !tokens.includes("patch")) return false;
      return tokens.some((w) => {
        if (w === "file") return false;
        const vg = WRITE_GROUP_OF.get(w);
        return vg === "update" || vg === "create";
      });
    });
    if (fileWrites.length > 0) return fileWrites;
  }
  if (into.size === 0) return byName;
  return writes.filter(
    (ts) => !nameParts(ts.name).objects.some((o) => into.has(o)) && [...parameterWords(ts)].some((w) => into.has(w)),
  );
}

/**
 * Of the `writes` a request names, the ones that make the change itself: those
 * whose object word the request mentions FIRST. "Add a comment and an issue"
 * names both `create-comment` and `create-issue`; the request's first object
 * is the comment, so only `create-comment` closes it. ("Add a comment to issue
 * 12" names only `create-comment`: "issue" follows a destination word, see
 * {@link requestedWriteTools}.) Falls back to all `writes` when no object word
 * can be ordered. Pure.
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

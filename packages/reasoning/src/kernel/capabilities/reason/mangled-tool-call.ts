/**
 * Reactive detection and repair hint for underscore-mangled prose/fenced-JSON
 * pseudo-tool-calls that uniquely normalize to an active visible slash tool
 * (e.g. `tracker_tracker-create-issue` -> `tracker/tracker-create-issue`).
 *
 * Zero prompt tokens added on native tool calls; fires only when a model emits
 * text referencing a mangled slash tool in a call-like or JSON/fenced-block turn.
 */

export interface MangledToolMatch {
  readonly mangled: string;
  readonly resolved: string;
}

const JSON_TOOL_NAME_RE = /["'](?:name|tool|tool_name|function)["']\s*:\s*["']([a-zA-Z0-9_-]+)["']/g;
const JSON_KEYED_CALL_RE = /["']([a-zA-Z0-9_-]+)["']\s*:\s*\{/g;
const FUNC_CALL_RE = /\b([a-zA-Z][a-zA-Z0-9_-]*_[a-zA-Z0-9_-]*)\s*\(/g;
const IDENT_WITH_UNDERSCORE_RE = /\b([a-zA-Z][a-zA-Z0-9_-]*_[a-zA-Z0-9_-]*)\b/g;
const FENCED_OR_JSON_OBJ_RE = /```[\s\S]*?```|\{[\s\S]*?["'][^"']+["']\s*:[\s\S]*?\}/;

const foldSeparators = (s: string): string => s.toLowerCase().replace(/[/_-]+/g, "_");

/**
 * Uniquely normalize an underscore-mangled tool name to an active visible slash
 * tool. Returns `undefined` when `rawName` already exists verbatim, contains a
 * slash, or matches 0 or >1 visible slash tools (ambiguous).
 */
export function normalizeMangledSlashToolName(
  rawName: string,
  tools: readonly { readonly name: string }[],
): string | undefined {
  const trimmed = rawName.trim();
  if (trimmed.length === 0 || trimmed.includes("/") || !trimmed.includes("_")) return undefined;
  const exactSet = new Set(tools.map((t) => t.name));
  if (exactSet.has(trimmed)) return undefined;

  const slashTools = tools.filter((t) => t.name.includes("/"));
  if (slashTools.length === 0) return undefined;

  const lower = trimmed.toLowerCase();
  const slashToUnderscore = slashTools.filter((t) => t.name.replace(/\//g, "_").toLowerCase() === lower);
  if (slashToUnderscore.length === 1) return slashToUnderscore[0]!.name;
  if (slashToUnderscore.length > 1) return undefined;

  const folded = foldSeparators(trimmed);
  const foldedMatches = slashTools.filter((t) => foldSeparators(t.name) === folded);
  return foldedMatches.length === 1 ? foldedMatches[0]!.name : undefined;
}

function collectMatches(re: RegExp, text: string, out: string[]): void {
  for (const m of text.matchAll(re)) {
    if (m[1]) out.push(m[1]);
  }
}

/**
 * Detect underscore-mangled pseudo-tool-calls in prose or fenced JSON that
 * uniquely normalize to an active visible slash tool.
 */
export function detectMangledSlashToolCalls(
  text: string,
  tools: readonly { readonly name: string }[],
): readonly MangledToolMatch[] {
  if (text.trim().length === 0 || !tools.some((t) => t.name.includes("/"))) return [];

  const candidates: string[] = [];
  collectMatches(JSON_TOOL_NAME_RE, text, candidates);
  collectMatches(JSON_KEYED_CALL_RE, text, candidates);
  collectMatches(FUNC_CALL_RE, text, candidates);
  if (FENCED_OR_JSON_OBJ_RE.test(text)) {
    collectMatches(IDENT_WITH_UNDERSCORE_RE, text, candidates);
  }

  const seen = new Set<string>();
  const matches: MangledToolMatch[] = [];
  for (const cand of candidates) {
    if (seen.has(cand)) continue;
    seen.add(cand);
    const resolved = normalizeMangledSlashToolName(cand, tools);
    if (resolved !== undefined) {
      matches.push({ mangled: cand, resolved });
    }
  }
  return matches;
}

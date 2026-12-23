/**
 * Deterministic CLI healer for `rax cortex <noun> [verb]` control-plane operations (Item 267).
 */
import type { JsonSchemaObject } from "./cortex-ops-schema.js";
import { resolveSchemaType } from "./cortex-ops-schema.js";

/** Canonical Cortex control-plane nouns (`${noun}.${verb}` op IDs). */
export const CORTEX_OP_NOUNS = [
  "status",
  "runs",
  "inbox",
  "autonomic",
  "reflex",
  "worker",
  "team",
  "peer",
  "memory",
  "mcp",
  "skills",
  "lab",
  "eval",
  "settings",
] as const;

/** Union of canonical Cortex op nouns. */
export type CortexOpNoun = (typeof CORTEX_OP_NOUNS)[number];

const NOUN_SYNONYMS: Readonly<Record<string, CortexOpNoun>> = {
  bot: "autonomic",
  bots: "autonomic",
  agent: "autonomic",
  agents: "autonomic",
  autonomics: "autonomic",
  trigger: "reflex",
  triggers: "reflex",
  automation: "reflex",
  automations: "reflex",
  reflexes: "reflex",
  run: "runs",
  skill: "skills",
  workers: "worker",
  teams: "team",
  setting: "settings",
  config: "settings",
  prefs: "settings",
  preferences: "settings",
  mem: "memory",
  memories: "memory",
  evals: "eval",
};

const VERB_SYNONYMS: Readonly<Record<string, string>> = {
  ls: "list",
  all: "list",
  rm: "delete",
  remove: "delete",
  del: "delete",
  destroy: "delete",
  show: "get",
  inspect: "get",
  view: "get",
  info: "get",
  describe: "get",
  read: "get",
  add: "create",
  new: "create",
  make: "create",
  edit: "update",
  set: "update",
  patch: "update",
  modify: "update",
};

const FLAG_ID_SYNONYMS: ReadonlySet<string> = new Set([
  "slug",
  "run",
  "bot",
  "agent",
  "trigger",
  "item",
  "server",
  "worker",
  "team",
]);

const PRIMARY_ID_FIELDS: readonly string[] = [
  "id",
  "runId",
  "agentId",
  "workItemId",
  "gateId",
  "triggerId",
  "botId",
  "serverId",
  "workerId",
  "teamId",
  "skillId",
  "name",
  "key",
  "path",
];

const PLACEHOLDER_RE = /<[a-zA-Z0-9_-]+>/;

/** Detect an angle-bracket template placeholder (e.g. `<id>`, `<run-id>`) in raw CLI args. */
export function detectPlaceholder(argv: readonly string[]): string | undefined {
  for (const token of argv) {
    const match = PLACEHOLDER_RE.exec(token);
    if (match !== null) return match[0];
  }
  return undefined;
}

/** Check whether `argv` targets the generic `/api/ops` CLI rather than the Cortex server launcher. */
export function isOpsInvocation(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  const first = argv[0]!;
  if (first === "--url" || first.startsWith("--url=")) return true;
  return !first.startsWith("-");
}

/** Compute exact Levenshtein edit distance between two strings. */
export function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    prev = curr;
  }
  return prev[n]!;
}

/** Return the closest candidate within `maxDistance` (default 2), or `undefined`. */
export function closestMatch(
  input: string,
  candidates: readonly string[],
  maxDistance = 2,
): string | undefined {
  const target = input.toLowerCase();
  let best: string | undefined;
  let bestDist = maxDistance + 1;
  for (const candidate of candidates) {
    const dist = levenshtein(target, candidate.toLowerCase());
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

/** Convert kebab-case flag name to camelCase property name. */
export function kebabToCamel(name: string): string {
  return name.replace(/-([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

/** Convert camelCase property name to kebab-case CLI flag name. */
export function camelToKebab(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

/** Resolve a noun argument: exact canonical match, or suggested healing target. */
export function resolveNoun(
  raw: string,
):
  | { readonly ok: true; readonly noun: CortexOpNoun }
  | { readonly ok: false; readonly suggestion?: CortexOpNoun; readonly reason: "synonym" | "typo" | "unknown" } {
  const lower = raw.toLowerCase();
  if ((CORTEX_OP_NOUNS as readonly string[]).includes(lower)) {
    return { ok: true, noun: lower as CortexOpNoun };
  }
  const syn = NOUN_SYNONYMS[lower];
  if (syn !== undefined) return { ok: false, suggestion: syn, reason: "synonym" };
  const near = closestMatch(lower, CORTEX_OP_NOUNS, 2) as CortexOpNoun | undefined;
  if (near !== undefined) return { ok: false, suggestion: near, reason: "typo" };
  return { ok: false, reason: "unknown" };
}

/** Suggest a canonical verb for a noun from synonym map or Levenshtein distance <= 2. */
export function suggestVerb(
  raw: string,
  availableVerbs: readonly string[],
): { readonly suggestion?: string; readonly reason: "synonym" | "typo" | "unknown" } {
  const lower = raw.toLowerCase();
  const syn = VERB_SYNONYMS[lower];
  if (syn !== undefined && availableVerbs.includes(syn)) {
    return { suggestion: syn, reason: "synonym" };
  }
  const near = closestMatch(lower, availableVerbs, 2);
  if (near !== undefined) return { suggestion: near, reason: "typo" };
  return { reason: "unknown" };
}

/** Resolve a primary identifier field name in a JSON Schema for positional-arg recovery. */
export function findPrimaryIdField(schema: JsonSchemaObject): string | undefined {
  const props = schema.properties ?? {};
  if (Object.keys(props).length === 0) return undefined;
  const required = new Set(schema.required ?? []);

  for (const field of PRIMARY_ID_FIELDS) {
    if (required.has(field) && field in props) return field;
  }
  if (required.size === 1) {
    const only = [...required][0]!;
    if (only in props && resolveSchemaType(props[only]) === "string") return only;
  }
  const optionalMatches = PRIMARY_ID_FIELDS.filter((field) => field in props);
  return optionalMatches.length === 1 ? optionalMatches[0] : undefined;
}

/** Match a CLI flag name against schema properties (exact or kebab/camel normalized). */
export function matchSchemaProperty(rawFlag: string, schema: JsonSchemaObject): string | undefined {
  const props = schema.properties ?? {};
  if (rawFlag in props) return rawFlag;
  const camel = kebabToCamel(rawFlag);
  if (camel in props) return camel;
  const lower = camel.toLowerCase();
  return Object.keys(props).find((key) => key.toLowerCase() === lower);
}

/** Suggest a schema property for an unknown CLI flag via ID synonyms or Levenshtein <= 2. */
export function suggestFlag(rawFlag: string, schema: JsonSchemaObject): string | undefined {
  const props = schema.properties ?? {};
  const propNames = Object.keys(props);
  if (propNames.length === 0) return undefined;

  const lower = rawFlag.toLowerCase();
  const camel = kebabToCamel(lower);
  if (FLAG_ID_SYNONYMS.has(lower) || FLAG_ID_SYNONYMS.has(camel)) {
    if ("id" in props) return "id";
    const primary = findPrimaryIdField(schema);
    if (primary !== undefined) return primary;
  }

  const byCamel = closestMatch(camel, propNames, 2);
  if (byCamel !== undefined) return byCamel;

  const kebabMap = new Map(propNames.map((p) => [camelToKebab(p), p]));
  const byKebab = closestMatch(lower, [...kebabMap.keys()], 2);
  return byKebab !== undefined ? kebabMap.get(byKebab) : undefined;
}

/** Format a crisp healing error guaranteed to be at most 3 lines ending in `next: ...`. */
export function formatHealError(
  headline: string,
  detail: string | undefined,
  nextCmd: string,
): string {
  const lines = [headline.trim()];
  if (detail !== undefined && detail.trim() !== "") lines.push(detail.trim());
  lines.push(`next: ${nextCmd.trim()}`);
  return lines.slice(0, 3).join("\n");
}

/**
 * Where each global variable is referenced: how many saved gateway agents and saved prompts use its
 * token. A cheap scan of stored JSON/text (no resolution), for the Lab > Variables list and the
 * delete warning. A secret is referenced as `secret.NAME`, a plain variable as `NAME`.
 */
import { getGatewayAgents } from "../db/queries.js";
import { listPrompts } from "../db/prompt-queries.js";
import type { CortexDb } from "../db/toolset-queries.js";
import { BUILTIN_VARIABLE_NAMES } from "./builtin-variables.js";

const TOKEN = /\{\{\s*([\w.]+)\s*\}\}/g;

/** Deduped token names (secret ones kept, as `secret.NAME`) in every string leaf of `input`. */
export function scanAllTokens(input: unknown): string[] {
  const out = new Set<string>();
  const visit = (node: unknown): void => {
    if (typeof node === "string") for (const m of node.matchAll(TOKEN)) out.add(m[1]!);
    else if (Array.isArray(node)) node.forEach(visit);
    else if (node !== null && typeof node === "object") Object.values(node as Record<string, unknown>).forEach(visit);
  };
  visit(input);
  return [...out];
}

/** Token names a config or prompt references: plain `{{name}}` and secret `{{secret.NAME}}` (listed as `NAME`). */
export interface VariableRefs {
  plain: string[];
  secret: string[];
}

/** The variables `payload` (any JSON-ish value or a string) references, split plain / secret. Same grammar as the resolver. */
export function variableRefsOf(payload: unknown): VariableRefs {
  const refs: VariableRefs = { plain: [], secret: [] };
  for (const t of scanAllTokens(payload)) {
    if (t.startsWith("secret.")) refs.secret.push(t.slice("secret.".length));
    else refs.plain.push(t);
  }
  return refs;
}

/** One global as far as {@link describeVariableUse} needs it. */
export interface GlobalSnapshotEntry {
  name: string;
  type: string;
  secret: boolean;
}

/** How one reference is satisfied. */
export interface VariableUse {
  name: string;
  satisfiedBy: "agent" | "global" | "builtin" | "missing";
  type?: string;
  secret?: boolean;
}

/**
 * For each reference, which layer satisfies it (the resolver's precedence: the agent's own definitions,
 * then globals, then built-ins, else missing). A secret ref is `global` when a secret global of that name
 * exists, else `missing`. Pure.
 *
 * @param agentVariableNames - Names the agent itself defines (optional).
 */
export function describeVariableUse(
  refs: VariableRefs,
  globals: readonly GlobalSnapshotEntry[],
  agentVariableNames: readonly string[] = [],
): VariableUse[] {
  const byName = new Map(globals.map((g) => [g.name, g]));
  const out: VariableUse[] = [];
  for (const name of refs.plain) {
    if (agentVariableNames.includes(name)) out.push({ name, satisfiedBy: "agent" });
    else {
      const g = byName.get(name);
      if (g !== undefined && !g.secret) out.push({ name, satisfiedBy: "global", type: g.type });
      else if (BUILTIN_VARIABLE_NAMES.includes(name)) out.push({ name, satisfiedBy: "builtin", type: "string" });
      else out.push({ name, satisfiedBy: "missing" });
    }
  }
  for (const name of refs.secret) {
    const g = byName.get(name);
    out.push(g?.secret ? { name, satisfiedBy: "global", type: g.type, secret: true } : { name, satisfiedBy: "missing", secret: true });
  }
  return out;
}

/** How many globals `payload` references, split plain and secret (what an export's "include variables" would carry). */
export function referencedGlobalCounts(payload: unknown, globals: readonly GlobalSnapshotEntry[]): { plain: number; secret: number } {
  const uses = describeVariableUse(variableRefsOf(payload), globals).filter((u) => u.satisfiedBy === "global");
  return { plain: uses.filter((u) => u.secret !== true).length, secret: uses.filter((u) => u.secret === true).length };
}

/** A note about a global an export references but the file cannot carry. */
export interface VariableExportNote {
  /** The prompt the reference is in (its name, or its id when unnamed). */
  readonly source: string;
  readonly name: string;
  readonly secret: boolean;
  readonly note: string;
}

/**
 * Notes for the globals the exported prompts reference: a plain global is listed by name (the file keeps
 * the placeholder), a secret global "needs a value on the target" (a secret is never exported).
 * Kept beside the file, not in it: the prompt file format is unchanged.
 */
export function promptVariableNotes(
  prompts: readonly { id: number; name: string; body: string }[],
  globals: readonly GlobalSnapshotEntry[],
): VariableExportNote[] {
  const out: VariableExportNote[] = [];
  for (const p of prompts) {
    for (const use of describeVariableUse(variableRefsOf(p.body), globals)) {
      if (use.satisfiedBy !== "global") continue;
      out.push({
        source: p.name.trim() !== "" ? p.name : `#${p.id}`,
        name: use.name,
        secret: use.secret === true,
        note: use.secret
          ? "Needs a value on the target: define this secret there (Lab > Variables). It is never exported."
          : "A global variable here; the file keeps the placeholder. Define a variable with this name on the target.",
      });
    }
  }
  return out;
}

/** How many agents and prompts reference one variable. */
export interface VariableUsage {
  agents: number;
  prompts: number;
}

const parseJson = (s: string): unknown => {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return s;
  }
};

/** Usage per token name across saved agents (their config) and saved prompts (their body). */
export function variableUsage(db: CortexDb): Map<string, VariableUsage> {
  const usage = new Map<string, VariableUsage>();
  const bump = (token: string, key: keyof VariableUsage): void => {
    const u = usage.get(token) ?? { agents: 0, prompts: 0 };
    u[key] += 1;
    usage.set(token, u);
  };
  for (const a of getGatewayAgents(db)) for (const t of scanAllTokens(parseJson(a.config))) bump(t, "agents");
  for (const p of listPrompts(db)) for (const t of scanAllTokens(p.body)) bump(t, "prompts");
  return usage;
}

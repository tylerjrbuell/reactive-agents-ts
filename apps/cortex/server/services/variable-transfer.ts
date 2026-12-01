/**
 * Global variables in import and export.
 *
 * - The `cortex-variables` file ({@link variablesToFile}, {@link parseVariablesFile}): the whole Variables
 *   list as `{ format: "cortex-variables", version: 1, exportedAt, variables }`.
 * - The optional bundle ({@link bundleReferenced}): the non-secret globals an exported prompt file or agent
 *   file references, carried as `variables: { format, version, variables, secretNames }` beside the main
 *   content. Opt-in; a file without it imports exactly as before.
 * - ONE plan ({@link planVariableImport}, pure) that every import reuses (the variables file, prompt import,
 *   agent import), and {@link applyVariablesPlan}, which executes it in one transaction.
 *
 * SECURITY: a secret's value is never read here. A secret row is written as `{ name, secret: true }` with
 * no value, a hostile file's secret value is dropped on parse, and an import never creates a secret: it
 * reports it as `needs-value` (set it in Lab > Variables on the target). Every entry, whatever its source,
 * passes the one validator (`validateVariableInput`); a file is untrusted input (size and count capped,
 * control characters removed, unknown fields ignored, never read).
 */
import {
  getVariableByName,
  insertVariable,
  listVariables,
  updateVariable,
  validateVariableInput,
  type VariableRow,
} from "../db/variable-queries.js";
import type { CortexDb } from "../db/toolset-queries.js";
import { plainText } from "./prompt-file.js";
import { describeVariableUse, variableRefsOf, type VariableRefs, type VariableUse } from "./variable-usage.js";
import type { VariableType } from "./resolve-template.js";

/** The `format` value of a variables file and of an embedded bundle. */
export const VARIABLES_FILE_FORMAT = "cortex-variables";
/** The newest version this build reads and writes. */
export const VARIABLES_FILE_VERSION = 1;
/** Largest variables file accepted, in bytes (same cap as the prompt and agent files). */
export const MAX_VARIABLES_FILE_BYTES = 2_000_000;
/** Most variables one file or bundle may carry. */
export const MAX_VARIABLES = 500;
const MAX_NAME = 64;

/** One variable as written in a file. A secret has no `value`, ever. */
export interface VariableFileEntry {
  readonly name: string;
  readonly type: VariableType;
  /** Plain variables only. */
  readonly value?: string;
  readonly description: string;
  readonly enumValues: readonly string[];
  readonly secret: boolean;
}

/** The whole variables file. */
export interface VariablesFile {
  readonly format: typeof VARIABLES_FILE_FORMAT;
  readonly version: number;
  readonly exportedAt: string;
  readonly variables: readonly VariableFileEntry[];
}

/** The variables an export carries along: non-secret globals with their values, plus secret NAMES. */
export interface VariableBundle {
  readonly variables: readonly VariableFileEntry[];
  /** Secrets the content references; the target must set its own value. */
  readonly secretNames: readonly string[];
}

/** The embedded form of a {@link VariableBundle} (prompt file `variables`, agent file metadata). */
export interface VariableBlock extends VariableBundle {
  readonly format: typeof VARIABLES_FILE_FORMAT;
  readonly version: number;
}

/** Key of the bundle inside an agent file's `metadata`. */
export const AGENT_FILE_VARIABLES_KEY = "cortex-variables";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A stored row as a file entry. A secret row is written WITHOUT its value, whatever the row holds. */
function entryOfRow(r: Pick<VariableRow, "name" | "type" | "value" | "description" | "enumValues" | "secret">): VariableFileEntry {
  const base = { name: r.name, type: r.type, description: r.description, enumValues: [...r.enumValues], secret: r.secret };
  return r.secret ? base : { ...base, value: r.value ?? "" };
}

/** Every variable as the file. Secrets are names only. `now` is the export time (injected for tests). */
export function variablesToFile(rows: readonly VariableRow[], options: { readonly now?: Date } = {}): VariablesFile {
  return {
    format: VARIABLES_FILE_FORMAT,
    version: VARIABLES_FILE_VERSION,
    exportedAt: (options.now ?? new Date()).toISOString(),
    variables: rows.map(entryOfRow),
  };
}

/**
 * The globals `refs` reference: each referenced non-secret global with its value, and the names of the
 * referenced secrets. A name no global defines is left out (nothing to carry).
 */
export function bundleReferenced(rows: readonly VariableRow[], refs: VariableRefs): VariableBundle {
  const byName = new Map(rows.map((r) => [r.name, r]));
  const variables: VariableFileEntry[] = [];
  for (const name of [...new Set(refs.plain)].sort()) {
    const r = byName.get(name);
    if (r !== undefined && !r.secret) variables.push(entryOfRow(r));
  }
  return { variables, secretNames: [...new Set(refs.secret)].sort() };
}

/** A bundle as the block a file embeds. */
export const variablesBlock = (bundle: VariableBundle): VariableBlock => ({
  format: VARIABLES_FILE_FORMAT,
  version: VARIABLES_FILE_VERSION,
  variables: bundle.variables,
  secretNames: bundle.secretNames,
});

/**
 * A bundle as a commented TypeScript block ("Export as code"): code cannot carry Cortex globals, so they
 * are documentation for whoever runs the agent. Every line is a `//` line: a value is written as an escaped
 * JSON string (no raw newline), and U+2028 / U+2029, which end a line comment in JavaScript, are escaped too.
 * A secret is its name only.
 */
export function variablesComment(bundle: VariableBundle): string {
  const separators = new RegExp(`[${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`, "g");
  const oneLine = (s: string): string => JSON.stringify(s).replace(separators, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
  const lines = ["// Cortex variables: globals this agent references as {{name}}. Define them on the machine that runs it."];
  for (const v of bundle.variables) {
    lines.push(`// ${v.name} = ${oneLine(v.value ?? "")}${v.description !== "" ? `  (${oneLine(v.description)})` : ""}`);
  }
  for (const name of bundle.secretNames) lines.push(`// ${name}: secret, needs a value on the target (never exported)`);
  return `${lines.join("\n")}\n`;
}

/** A bundle with nothing in it is not written at all. */
export const bundleIsEmpty = (b: VariableBundle): boolean => b.variables.length === 0 && b.secretNames.length === 0;

/** An entry of the file that cannot be imported (the rest still can). */
export interface VariableFileProblem {
  /** Position in the file's list, from 1. */
  readonly position: number;
  readonly name?: string;
  readonly message: string;
}

/** Entries from an untrusted list: each through the one validator; a secret's value is never read. */
function entriesOf(list: readonly unknown[]): { entries: VariableFileEntry[]; problems: VariableFileProblem[] } {
  const entries: VariableFileEntry[] = [];
  const problems: VariableFileProblem[] = [];
  const seen = new Set<string>();
  list.forEach((raw, i) => {
    const position = i + 1;
    if (!isRecord(raw)) return void problems.push({ position, message: "Not a variable object." });
    const name = typeof raw.name === "string" ? plainText(raw.name).trim() : "";
    const bad = (message: string): number => problems.push({ position, ...(name ? { name } : {}), message });
    const secret = raw.secret === true;
    const type = raw.type === undefined ? "string" : raw.type;
    if (typeof type !== "string") return void bad("The type is not text.");
    let value: string | undefined;
    if (!secret) {
      const v = raw.value;
      if (typeof v !== "string" && typeof v !== "number") return void bad("The value is missing.");
      value = plainText(String(v));
    }
    const description = typeof raw.description === "string" ? plainText(raw.description) : "";
    const enumValues = Array.isArray(raw.enumValues) ? raw.enumValues.filter((x): x is string => typeof x === "string").map(plainText) : [];
    const v = validateVariableInput({ name, type, value: secret ? "x" : value, description, enumValues, secret }, undefined, []);
    if (!v.ok) return void bad(v.error);
    if (seen.has(v.name)) return void bad(`"${v.name}" is listed twice.`);
    seen.add(v.name);
    entries.push({
      name: v.name,
      type: v.type,
      description: v.description,
      enumValues: v.enumValues,
      secret: v.secret,
      ...(v.secret ? {} : { value: v.value ?? "" }),
    });
  });
  return { entries, problems };
}

/** Why a whole variables file was refused. */
export type VariablesFileReason = "too-large" | "not-json" | "not-a-variables-file" | "unsupported-version" | "too-many-variables" | "no-variables";

export type ParsedVariablesFile =
  | { readonly ok: true; readonly entries: readonly VariableFileEntry[]; readonly problems: readonly VariableFileProblem[] }
  | { readonly ok: false; readonly reason: VariablesFileReason; readonly message: string; readonly problems?: readonly VariableFileProblem[] };

/** Read a variables file's text: refused whole with a reason, or the valid entries plus the ones that cannot import. */
export function parseVariablesFile(text: string): ParsedVariablesFile {
  if (Buffer.byteLength(text, "utf8") > MAX_VARIABLES_FILE_BYTES) {
    return { ok: false, reason: "too-large", message: `The file is larger than ${MAX_VARIABLES_FILE_BYTES / 1_000_000} MB.` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not-json", message: "The file is not valid JSON." };
  }
  if (!isRecord(parsed) || parsed.format !== VARIABLES_FILE_FORMAT) {
    return { ok: false, reason: "not-a-variables-file", message: 'This is not a Cortex variables file (its "format" is not "cortex-variables").' };
  }
  const version = parsed.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    return { ok: false, reason: "not-a-variables-file", message: "The file has no valid version number." };
  }
  if (version > VARIABLES_FILE_VERSION) {
    return {
      ok: false,
      reason: "unsupported-version",
      message: `The file is version ${version}; this Cortex reads up to version ${VARIABLES_FILE_VERSION}. Update Cortex to import it.`,
    };
  }
  if (!Array.isArray(parsed.variables)) return { ok: false, reason: "not-a-variables-file", message: 'The file has no "variables" list.' };
  if (parsed.variables.length > MAX_VARIABLES) {
    return { ok: false, reason: "too-many-variables", message: `The file holds ${parsed.variables.length} variables; the limit is ${MAX_VARIABLES}.` };
  }
  const { entries, problems } = entriesOf(parsed.variables);
  if (entries.length === 0) {
    return {
      ok: false,
      reason: "no-variables",
      message: parsed.variables.length === 0 ? "The file holds no variables." : "None of the variables in the file can be imported.",
      ...(problems.length > 0 ? { problems } : {}),
    };
  }
  return { ok: true, entries, problems };
}

/**
 * Read a bundle embedded in a prompt file or agent file. `undefined` when the file has none (an older
 * file); a block that cannot be read yields an empty bundle and the reason in `problems`, never a refusal
 * of the main import.
 */
export function parseVariableBlock(raw: unknown): { bundle: VariableBundle; problems: VariableFileProblem[] } | undefined {
  if (raw === undefined || raw === null) return undefined;
  const none = (message: string) => ({ bundle: { variables: [], secretNames: [] }, problems: [{ position: 0, message }] });
  if (!isRecord(raw) || raw.format !== VARIABLES_FILE_FORMAT) return none("The bundled variables are not in the cortex-variables format; they were ignored.");
  if (typeof raw.version !== "number" || !Number.isInteger(raw.version) || raw.version < 1 || raw.version > VARIABLES_FILE_VERSION) {
    return none(`The bundled variables are version ${String(raw.version)}; this Cortex reads up to version ${VARIABLES_FILE_VERSION}. They were ignored.`);
  }
  const list = Array.isArray(raw.variables) ? raw.variables : [];
  const { entries, problems } = entriesOf(list.slice(0, MAX_VARIABLES));
  if (list.length > MAX_VARIABLES) problems.push({ position: 0, message: `Only the first ${MAX_VARIABLES} bundled variables were read.` });
  const secretNames: string[] = [];
  for (const n of Array.isArray(raw.secretNames) ? raw.secretNames.slice(0, MAX_VARIABLES) : []) {
    if (typeof n !== "string") continue;
    const name = plainText(n).trim();
    if (name.length <= MAX_NAME && validateVariableInput({ name, secret: true, type: "string", value: "x" }, undefined, []).ok && !secretNames.includes(name)) {
      secretNames.push(name);
    }
  }
  return { bundle: { variables: entries, secretNames }, problems };
}

// ---------------------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------------------

/** What the plan does with one variable. */
export type VariableAction =
  /** Saved as a new global. */
  | "create"
  /** The target already has it with the same value: nothing to do. */
  | "same"
  /** The target has a different value; the target's is kept. */
  | "keep"
  /** The target's value is replaced by the file's. */
  | "overwrite"
  /** Saved under another name; the imported text follows it. */
  | "rename"
  /** Not imported. */
  | "skip"
  /** Points at an existing global; the imported text follows it. */
  | "map"
  /** A secret: the target must set its own value (never created from a file). */
  | "needs-value"
  /** Referenced but neither bundled nor defined here. */
  | "missing";

/** What the importer chose for one variable. */
export type VariableDecision =
  | { readonly action: "create" | "skip" | "keep" | "overwrite" | "rename" }
  | { readonly action: "map"; readonly to: string };

/** Choices for a plan: a default for name collisions, and per-variable decisions (a `Map`, so a hostile key is just data). */
export interface VariableChoices {
  readonly collision?: "keep" | "overwrite" | "rename";
  readonly byName?: ReadonlyMap<string, VariableDecision>;
}

/** A global as the plan needs it. A {@link VariableRow} fits. */
export interface ExistingVariable {
  readonly name: string;
  readonly type: string;
  readonly value: string | null;
  readonly secret: boolean;
}

/** One variable of a plan. */
export interface PlannedVariable {
  /** The name in the file or the content. */
  readonly name: string;
  readonly action: VariableAction;
  /** The name the content uses after the import (differs on `rename` and `map`). */
  readonly finalName: string;
  readonly type: string;
  readonly secret: boolean;
  /** Whether the file carried it. */
  readonly bundled: boolean;
  /** The bundled value (plain variables only). */
  readonly value?: string;
  /** The target's current value, when the names collide (plain variables only). */
  readonly existingValue?: string;
  readonly description: string;
  readonly enumValues: readonly string[];
  readonly collides: boolean;
}

/** The plan for the variables of an import. The same shape in every import preview. */
export interface VariablesPlan {
  readonly items: readonly PlannedVariable[];
  /** How each name the content references is satisfied on the target BEFORE the import. */
  readonly uses: readonly VariableUse[];
  readonly counts: Readonly<Record<VariableAction, number>>;
  /** Token renames the imported content needs (`rename` and `map`). */
  readonly renames: readonly { readonly from: string; readonly to: string }[];
  /** Plain sentences about choices that could not be honoured. */
  readonly notes: readonly string[];
  /** The plain globals here a `map` may point at. */
  readonly mapTargets: readonly string[];
}

/** Inputs of {@link planVariableImport}. */
export interface VariableImportInput {
  /** The target's globals. */
  readonly existing: readonly ExistingVariable[];
  /** What the file carries (none for an older file). */
  readonly bundle?: VariableBundle;
  /** What the imported content references, to flag what the target is missing. */
  readonly refs?: VariableRefs;
  /** Names the imported agent defines itself. */
  readonly agentVariableNames?: readonly string[];
  readonly choices?: VariableChoices;
}

/** The first free `name_n` (n from 2), or undefined when it would not be a valid name. */
function freeName(name: string, taken: ReadonlySet<string>): string | undefined {
  for (let n = 2; n < 1000; n++) {
    const candidate = `${name}_${n}`;
    if (candidate.length > MAX_NAME) return undefined;
    if (!taken.has(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Plan the variables of an import. Pure: the preview and the apply step share it.
 *
 * - A bundled plain variable the target lacks is `create`d with its bundled value; one it has with the same
 *   value is `same`; with a different value it is `keep` (default), `overwrite`, `rename` or `skip` by the
 *   importer's choice. A plain variable whose name is a local SECRET is never overwritten (it is renamed).
 * - Any plain variable may instead be `skip`ped or `map`ped to an existing plain global.
 * - A secret (bundled or referenced) is `same` when the target has a secret of that name, else `needs-value`.
 * - A referenced name the file did not carry and the target does not define is `missing`.
 */
export function planVariableImport(input: VariableImportInput): VariablesPlan {
  const byName = new Map(input.existing.map((e) => [e.name, e]));
  const bundle = input.bundle ?? { variables: [], secretNames: [] };
  const refs = input.refs ?? { plain: [], secret: [] };
  const choices = input.choices ?? {};
  const taken = new Set(byName.keys());
  const notes: string[] = [];
  const items: PlannedVariable[] = [];
  const renames: { from: string; to: string }[] = [];
  const mapTargets = input.existing.filter((e) => !e.secret).map((e) => e.name);

  /** The decision's `map` target when it is a real plain global here. */
  const mapTarget = (name: string, d: VariableDecision | undefined): string | undefined => {
    if (d?.action !== "map") return undefined;
    const t = byName.get(d.to);
    if (t !== undefined && !t.secret && d.to !== name) return d.to;
    notes.push(`"${d.to}" is not a variable here, so "${name}" was not mapped to it.`);
    return undefined;
  };

  const bundledNames = new Set<string>();
  const secretNames = new Set<string>(bundle.secretNames);
  for (const e of bundle.variables) {
    if (e.secret) {
      secretNames.add(e.name);
      continue;
    }
    bundledNames.add(e.name);
    const base = {
      name: e.name,
      type: e.type,
      secret: false,
      bundled: true,
      description: e.description,
      enumValues: e.enumValues,
      ...(e.value !== undefined ? { value: e.value } : {}),
    };
    const d = choices.byName?.get(e.name);
    if (d?.action === "skip") {
      items.push({ ...base, action: "skip", finalName: e.name, collides: false });
      continue;
    }
    const mapped = mapTarget(e.name, d);
    if (mapped !== undefined) {
      items.push({ ...base, action: "map", finalName: mapped, collides: false });
      renames.push({ from: e.name, to: mapped });
      continue;
    }
    const cur = byName.get(e.name);
    if (cur === undefined) {
      items.push({ ...base, action: "create", finalName: e.name, collides: false });
      taken.add(e.name);
      continue;
    }
    if (!cur.secret && cur.type === e.type && cur.value === e.value) {
      items.push({ ...base, action: "same", finalName: e.name, collides: false });
      continue;
    }
    const collide = { ...base, collides: true, ...(cur.secret ? {} : { existingValue: cur.value ?? "" }) };
    let wanted: "keep" | "overwrite" | "rename" =
      d?.action === "keep" || d?.action === "overwrite" || d?.action === "rename" ? d.action : (choices.collision ?? "keep");
    if (cur.secret) {
      if (wanted !== "rename") notes.push(`"${e.name}" is a secret here, so the file's plain variable of that name was saved under another name.`);
      wanted = "rename";
    }
    if (wanted === "keep") items.push({ ...collide, action: "keep", finalName: e.name });
    else if (wanted === "overwrite") items.push({ ...collide, action: "overwrite", finalName: e.name });
    else {
      const to = freeName(e.name, taken);
      if (to === undefined) {
        notes.push(`No free name was found for "${e.name}"; it was skipped.`);
        items.push({ ...collide, action: "skip", finalName: e.name });
      } else {
        taken.add(to);
        items.push({ ...collide, action: "rename", finalName: to });
        renames.push({ from: e.name, to });
      }
    }
  }

  const secretBase = (name: string) => ({ name, type: "string", secret: true, bundled: bundle.secretNames.includes(name) || bundle.variables.some((v) => v.name === name), description: "", enumValues: [] as string[], collides: false });
  const addSecret = (name: string): void => {
    if (choices.byName?.get(name)?.action === "skip") return void items.push({ ...secretBase(name), action: "skip", finalName: name });
    const cur = byName.get(name);
    if (cur?.secret === true) return void items.push({ ...secretBase(name), action: "same", finalName: name });
    if (cur !== undefined) notes.push(`A variable named "${name}" exists here and is not a secret; set a secret under another name in Lab > Variables.`);
    items.push({ ...secretBase(name), action: "needs-value", finalName: name });
  };
  for (const name of secretNames) addSecret(name);

  const uses = describeVariableUse(refs, input.existing.map((e) => ({ name: e.name, type: e.type, secret: e.secret })), input.agentVariableNames ?? []);
  for (const u of uses) {
    if (u.satisfiedBy !== "missing") continue;
    if (u.secret === true) {
      if (!secretNames.has(u.name)) addSecret(u.name);
      continue;
    }
    if (bundledNames.has(u.name)) continue;
    const d = choices.byName?.get(u.name);
    const base = { name: u.name, type: "string", secret: false, bundled: false, description: "", enumValues: [] as string[], collides: false };
    if (d?.action === "skip") {
      items.push({ ...base, action: "skip", finalName: u.name });
      continue;
    }
    const mapped = mapTarget(u.name, d);
    if (mapped !== undefined) {
      items.push({ ...base, action: "map", finalName: mapped });
      renames.push({ from: u.name, to: mapped });
    } else items.push({ ...base, action: "missing", finalName: u.name });
  }

  const counts: Record<VariableAction, number> = { create: 0, same: 0, keep: 0, overwrite: 0, rename: 0, skip: 0, map: 0, "needs-value": 0, missing: 0 };
  for (const i of items) counts[i.action]++;
  return { items, uses, counts, renames, notes, mapTargets };
}

/**
 * The variables plan for imported content (a prompt file's prompts, an agent file's fields): the bundle the
 * file carries (`block`, untrusted) plus every name the content references, against this database's globals.
 * `undefined` when the file has no bundle and the content references no variable, so a file that never used
 * variables previews exactly as before.
 */
export function planImportedContent(
  db: CortexDb,
  input: { readonly block: unknown; readonly content: unknown; readonly agentVariableNames?: readonly string[]; readonly choices?: VariableChoices },
): { plan: VariablesPlan; problems: readonly VariableFileProblem[] } | undefined {
  const parsed = parseVariableBlock(input.block);
  const refs = variableRefsOf(input.content);
  if (parsed === undefined && refs.plain.length === 0 && refs.secret.length === 0) return undefined;
  const plan = planVariableImport({
    existing: listVariables(db),
    ...(parsed ? { bundle: parsed.bundle } : {}),
    refs,
    ...(input.agentVariableNames ? { agentVariableNames: input.agentVariableNames } : {}),
    ...(input.choices ? { choices: input.choices } : {}),
  });
  return { plan, problems: parsed?.problems ?? [] };
}

/** The token renames of a plan as the map `rewriteTokens` takes. */
export const renameMapOf = (plan: VariablesPlan): Map<string, string> => new Map(plan.renames.map((r) => [r.from, r.to]));

// ---------------------------------------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------------------------------------

/** What an applied variables plan did. */
export type VariablesOutcome =
  | { readonly ok: true; readonly created: number; readonly overwritten: number }
  | { readonly ok: false; readonly error: string };

/** The items of a plan that write a row. */
const writes = (plan: VariablesPlan): PlannedVariable[] => plan.items.filter((i) => i.action === "create" || i.action === "rename" || i.action === "overwrite");

/**
 * Check that `plan` still fits the database, through the one validator, BEFORE anything is written (a name
 * taken since the preview, a plain variable that became a secret). The error, or undefined when it fits.
 */
export function checkVariablesPlan(db: CortexDb, plan: VariablesPlan): string | undefined {
  const rows = listVariables(db);
  const names = new Set(rows.map((r) => r.name));
  for (const i of writes(plan)) {
    const input = { name: i.finalName, type: i.type, value: i.value ?? "", description: i.description, enumValues: i.enumValues, secret: false };
    if (i.action === "overwrite") {
      const cur = rows.find((r) => r.name === i.finalName);
      if (cur === undefined || cur.secret) return `"${i.finalName}" can no longer be replaced (it is not a plain variable here).`;
      const v = validateVariableInput(input, cur, [...names].filter((n) => n !== cur.name));
      if (!v.ok) return v.error;
    } else {
      const v = validateVariableInput(input, undefined, [...names]);
      if (!v.ok) return v.error;
      names.add(i.finalName);
    }
  }
  return undefined;
}

/**
 * Write the plan's rows WITHOUT opening a transaction, for a caller that wraps this and the main import in
 * one. Call {@link checkVariablesPlan} first. Returns the counts.
 */
export function writeVariablesPlan(db: CortexDb, plan: VariablesPlan): { created: number; overwritten: number } {
  let created = 0;
  let overwritten = 0;
  for (const i of writes(plan)) {
    const meta = { name: i.finalName, type: i.type as VariableType, description: i.description, enumValues: i.enumValues };
    if (i.action === "overwrite") {
      const cur = getVariableByName(db, i.finalName);
      if (cur !== null && updateVariable(db, cur.id, meta, i.value ?? "")) overwritten++;
    } else {
      insertVariable(db, { ...meta, secret: false }, i.value ?? "");
      created++;
    }
  }
  return { created, overwritten };
}

/** Execute `plan` in one transaction (all or nothing). */
export function applyVariablesPlan(db: CortexDb, plan: VariablesPlan): VariablesOutcome {
  const problem = checkVariablesPlan(db, plan);
  if (problem !== undefined) return { ok: false, error: problem };
  try {
    let result = { created: 0, overwritten: 0 };
    db.transaction(() => {
      result = writeVariablesPlan(db, plan);
    })();
    return { ok: true, ...result };
  } catch (e) {
    return { ok: false, error: isRecord(e) && typeof e.message === "string" ? e.message : String(e) };
  }
}

import { BUILTIN_VARIABLE_NAMES } from "../services/builtin-variables.js";
import type { VariableType } from "../services/resolve-template.js";
import type { CortexDb } from "./toolset-queries.js";

type Database = CortexDb;

/**
 * A global variable (`cortex_variables`): defined once in Lab > Variables, usable as `{{name}}` in every
 * place templates resolve. A SECRET one is used as `{{secret.name}}`; its value is never in this table
 * (it is sealed in the per-user key store, `services/global-variables.ts`), so `value` is null for it.
 */
export interface VariableRow {
  id: number;
  name: string;
  type: VariableType;
  /** The plain value; null for a secret (sealed elsewhere). */
  value: string | null;
  description: string;
  enumValues: string[];
  secret: boolean;
  /** Reserved for a future workspace scope; only `global` is accepted today. */
  scope: string;
  createdAt: number;
  updatedAt: number;
}

/** A variable as the API sends it: a secret never carries a value, only that it is set. */
export interface VariableView extends Omit<VariableRow, "value"> {
  /** The plain value; absent for a secret. */
  value?: string;
  /** Secrets only: whether a value is stored. */
  set?: boolean;
}

export interface VariableInput {
  name?: string | undefined;
  type?: string | undefined;
  value?: string | number | undefined;
  description?: string | undefined;
  enumValues?: readonly string[] | undefined;
  secret?: boolean | undefined;
  scope?: string | undefined;
}

export type VariableValidation =
  | {
      ok: true;
      name: string;
      type: VariableType;
      /** Undefined on an update that leaves the value alone. */
      value: string | undefined;
      description: string;
      enumValues: string[];
      secret: boolean;
    }
  | { ok: false; error: string };

const VARIABLE_TYPES: readonly VariableType[] = ["string", "number", "enum", "multiline"];
const MAX_NAME = 64;
const MAX_VALUE = 20_000;
const MAX_DESCRIPTION = 500;
const MAX_ENUM_VALUES = 50;
/** One identifier, the `{{token}}` grammar's word characters without the dot (the dot is the `secret.` namespace). */
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Validate a global variable from a request body (never throws).
 *
 * @param existing - The stored row on an update, `undefined` on create. A secret flag is fixed at creation
 *   (turning a secret plain would reveal it; turning a plain one secret would leave the plain copy in
 *   history), and an update may leave `value` out to keep the stored one.
 * @param otherNames - Names of the other variables (names are unique across secret and plain).
 */
export function validateVariableInput(
  input: VariableInput,
  existing: VariableRow | undefined,
  otherNames: readonly string[],
): VariableValidation {
  const name = (input.name ?? existing?.name ?? "").trim();
  if (name === "") return { ok: false, error: "name is required" };
  if (name.length > MAX_NAME || !NAME_PATTERN.test(name)) {
    return { ok: false, error: `name must be letters, numbers and underscores, not starting with a number, at most ${MAX_NAME} characters` };
  }
  if (BUILTIN_VARIABLE_NAMES.includes(name)) return { ok: false, error: `"${name}" is a built-in variable and cannot be redefined` };
  if (name === "secret") return { ok: false, error: `"secret" is reserved for the {{secret.NAME}} namespace` };
  if (otherNames.includes(name)) return { ok: false, error: `a variable named "${name}" already exists` };

  const scope = input.scope ?? existing?.scope ?? "global";
  if (scope !== "global") return { ok: false, error: `scope "${scope}" is not supported (only "global")` };

  const secret = input.secret ?? existing?.secret ?? false;
  if (existing !== undefined && secret !== existing.secret) {
    return { ok: false, error: "a variable cannot change between secret and plain; delete it and create it again" };
  }
  const typeRaw = input.type ?? existing?.type ?? "string";
  const type = VARIABLE_TYPES.find((t) => t === typeRaw);
  if (type === undefined) return { ok: false, error: `type must be one of ${VARIABLE_TYPES.join(", ")}` };
  if (secret && type !== "string" && type !== "multiline") return { ok: false, error: "a secret is a string or multiline value" };

  const description = (input.description ?? existing?.description ?? "").trim();
  if (description.length > MAX_DESCRIPTION) return { ok: false, error: `description is at most ${MAX_DESCRIPTION} characters` };

  const enumValues: string[] = [];
  for (const v of input.enumValues ?? (type === "enum" ? existing?.enumValues : undefined) ?? []) {
    const s = typeof v === "string" ? v.trim() : "";
    if (s !== "" && !enumValues.includes(s)) enumValues.push(s);
  }
  if (type === "enum" && (enumValues.length === 0 || enumValues.length > MAX_ENUM_VALUES)) {
    return { ok: false, error: `an enum needs 1 to ${MAX_ENUM_VALUES} options` };
  }

  const value = input.value === undefined ? undefined : String(input.value);
  if (value === undefined && existing === undefined) return { ok: false, error: "value is required" };
  if (value !== undefined) {
    if (value.length > MAX_VALUE) return { ok: false, error: `value is at most ${MAX_VALUE} characters` };
    if (secret && value.trim() === "") return { ok: false, error: "a secret cannot be empty" };
    if (type === "number" && (value.trim() === "" || !Number.isFinite(Number(value)))) return { ok: false, error: "value must be a number" };
    if (type === "enum" && !enumValues.includes(value)) return { ok: false, error: `value must be one of: ${enumValues.join(", ")}` };
  }
  return { ok: true, name, type, value, description, enumValues: type === "enum" ? enumValues : [], secret };
}

type RawRow = {
  id: number;
  name: string;
  type: string;
  value: string | null;
  description: string;
  enum_values_json: string;
  secret: number;
  scope: string;
  created_at: number;
  updated_at: number;
};

const COLUMNS = "id, name, type, value, description, enum_values_json, secret, scope, created_at, updated_at";

function parseEnum(json: string): string[] {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function mapRow(r: RawRow): VariableRow {
  return {
    id: r.id,
    name: r.name,
    type: VARIABLE_TYPES.find((t) => t === r.type) ?? "string",
    value: r.value,
    description: r.description,
    enumValues: parseEnum(r.enum_values_json),
    secret: r.secret === 1,
    scope: r.scope,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listVariables(db: Database): VariableRow[] {
  return (db.prepare(`SELECT ${COLUMNS} FROM cortex_variables ORDER BY name ASC`).all() as RawRow[]).map(mapRow);
}

export function getVariable(db: Database, id: number): VariableRow | null {
  const row = db.prepare(`SELECT ${COLUMNS} FROM cortex_variables WHERE id = ?`).get(id) as RawRow | undefined;
  return row ? mapRow(row) : null;
}

export function getVariableByName(db: Database, name: string): VariableRow | null {
  const row = db.prepare(`SELECT ${COLUMNS} FROM cortex_variables WHERE name = ?`).get(name) as RawRow | undefined;
  return row ? mapRow(row) : null;
}

/** Insert a validated variable. `plainValue` is null for a secret (its value goes to the key store). */
export function insertVariable(
  db: Database,
  v: { name: string; type: VariableType; description: string; enumValues: readonly string[]; secret: boolean },
  plainValue: string | null,
): number {
  const now = Date.now();
  const r = db
    .prepare(
      "INSERT INTO cortex_variables (name, type, value, description, enum_values_json, secret, scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'global', ?, ?)",
    )
    .run(v.name, v.type, plainValue, v.description, JSON.stringify(v.enumValues), v.secret ? 1 : 0, now, now);
  return Number(r.lastInsertRowid);
}

/** Update a validated variable; `plainValue` undefined keeps the stored value. False when the id is unknown. */
export function updateVariable(
  db: Database,
  id: number,
  v: { name: string; type: VariableType; description: string; enumValues: readonly string[] },
  plainValue: string | undefined,
): boolean {
  const current = getVariable(db, id);
  if (!current) return false;
  db.prepare("UPDATE cortex_variables SET name = ?, type = ?, value = ?, description = ?, enum_values_json = ?, updated_at = ? WHERE id = ?").run(
    v.name,
    v.type,
    current.secret ? null : (plainValue ?? current.value),
    v.description,
    JSON.stringify(v.enumValues),
    Date.now(),
    id,
  );
  return true;
}

export function deleteVariable(db: Database, id: number): boolean {
  return db.prepare("DELETE FROM cortex_variables WHERE id = ?").run(id).changes > 0;
}

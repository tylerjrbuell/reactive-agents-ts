/**
 * Lab > Variables: the global variables API (`/api/variables`) and the pure helpers the tab and the
 * prompt picker share. A secret is write-only: the server never sends its value, only `set`.
 */

import { CORTEX_SERVER_URL } from "./constants.js";

export type GlobalVariableType = "string" | "number" | "enum" | "multiline";

/** One global variable as the server returns it. A secret has `set` and no `value`. */
export interface GlobalVariable {
  readonly id: number;
  readonly name: string;
  readonly type: GlobalVariableType;
  readonly value?: string;
  readonly description: string;
  readonly enumValues: readonly string[];
  readonly secret: boolean;
  readonly set?: boolean;
  readonly scope: string;
  readonly usage: { readonly agents: number; readonly prompts: number };
}

/** A built-in variable and its current value. */
export interface BuiltinVariable {
  readonly name: string;
  readonly value: string | null;
}

export type VariablesResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/** What to send when saving: a secret's `value` is left out on an edit that keeps it. */
export interface VariableBody {
  name?: string;
  type?: GlobalVariableType;
  value?: string;
  description?: string;
  enumValues?: string[];
  secret?: boolean;
}

interface Ctx {
  readonly base: string;
  readonly fetchFn?: typeof fetch;
}

const TYPES: readonly GlobalVariableType[] = ["string", "number", "enum", "multiline"];

async function call<T>(ctx: Ctx, path: string, init: RequestInit | undefined, read: (j: unknown) => T): Promise<VariablesResult<T>> {
  try {
    const res = await (ctx.fetchFn ?? fetch)(`${ctx.base}${path}`, init);
    const text = await res.text();
    let json: unknown = {};
    try {
      json = text === "" ? {} : JSON.parse(text);
    } catch {
      return { ok: false, error: `The server answered with something that is not JSON (HTTP ${res.status}). Restart Cortex and reload the page.` };
    }
    if (!res.ok) {
      const err = json !== null && typeof json === "object" && "error" in json && typeof json.error === "string" ? json.error : `HTTP ${res.status}`;
      return { ok: false, error: err };
    }
    return { ok: true, value: read(json) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** One server row narrowed to {@link GlobalVariable}; undefined when it is not one. */
export function variableOf(v: unknown): GlobalVariable | undefined {
  if (!isRecord(v) || typeof v.id !== "number" || typeof v.name !== "string") return undefined;
  const usage = isRecord(v.usage) ? v.usage : {};
  return {
    id: v.id,
    name: v.name,
    type: TYPES.find((t) => t === v.type) ?? "string",
    ...(typeof v.value === "string" ? { value: v.value } : {}),
    description: typeof v.description === "string" ? v.description : "",
    enumValues: Array.isArray(v.enumValues) ? v.enumValues.filter((x): x is string => typeof x === "string") : [],
    secret: v.secret === true,
    ...(typeof v.set === "boolean" ? { set: v.set } : {}),
    scope: typeof v.scope === "string" ? v.scope : "global",
    usage: { agents: typeof usage.agents === "number" ? usage.agents : 0, prompts: typeof usage.prompts === "number" ? usage.prompts : 0 },
  };
}

/** GET /api/variables. */
export const fetchVariables = (ctx: Ctx): Promise<VariablesResult<GlobalVariable[]>> =>
  call(ctx, "/api/variables", undefined, (j) => (Array.isArray(j) ? j.map(variableOf).filter((v): v is GlobalVariable => v !== undefined) : []));

/** GET /api/variables/builtins. */
export const fetchBuiltins = (ctx: Ctx): Promise<VariablesResult<BuiltinVariable[]>> =>
  call(ctx, "/api/variables/builtins", undefined, (j) =>
    isRecord(j) && Array.isArray(j.builtins)
      ? j.builtins.filter(isRecord).map((b) => ({ name: String(b.name), value: typeof b.value === "string" ? b.value : null }))
      : [],
  );

/** POST /api/variables. */
export const createVariable = (ctx: Ctx, body: VariableBody): Promise<VariablesResult<number>> =>
  call(ctx, "/api/variables", send("POST", body), (j) => (isRecord(j) && typeof j.id === "number" ? j.id : 0));

/** PATCH /api/variables/:id. */
export const patchVariable = (ctx: Ctx, id: number, body: VariableBody): Promise<VariablesResult<true>> =>
  call(ctx, `/api/variables/${id}`, send("PATCH", body), () => true as const);

/** DELETE /api/variables/:id. */
export const deleteVariable = (ctx: Ctx, id: number): Promise<VariablesResult<true>> => call(ctx, `/api/variables/${id}`, send("DELETE"), () => true as const);

/**
 * The values the server already has for `names` (a global or a built-in), by asking the one resolver
 * (`POST /api/template/resolve`; there is no client twin). Names it cannot satisfy are left out, so the
 * prompt picker asks only for those. Never throws: on any failure nothing is known and everything is asked.
 * Secrets are not asked for here (the picker never lists `secret.` tokens).
 */
export async function lookupKnownValues(names: readonly string[], ctx: Ctx = { base: CORTEX_SERVER_URL }): Promise<Record<string, string>> {
  if (names.length === 0) return {};
  const r = await call(ctx, "/api/template/resolve", send("POST", { payload: names.map((n) => `{{${n}}}`) }), (j) => {
    if (!isRecord(j) || !Array.isArray(j.resolved)) return {};
    const resolved: unknown[] = j.resolved;
    const unresolved = new Set(Array.isArray(j.unresolved) ? j.unresolved : []);
    const out: Record<string, string> = {};
    names.forEach((n, i) => {
      const v = resolved[i];
      if (!unresolved.has(n) && typeof v === "string") out[n] = v;
    });
    return out;
  });
  return r.ok ? r.value : {};
}

/** The warning shown before deleting a variable that saved agents or prompts reference. */
export function deleteWarning(v: GlobalVariable): string {
  const parts: string[] = [];
  if (v.usage.agents > 0) parts.push(`${v.usage.agents} saved agent${v.usage.agents === 1 ? "" : "s"}`);
  if (v.usage.prompts > 0) parts.push(`${v.usage.prompts} saved prompt${v.usage.prompts === 1 ? "" : "s"}`);
  const token = v.secret ? `{{secret.${v.name}}}` : `{{${v.name}}}`;
  return parts.length === 0
    ? `"${v.name}" is removed${v.secret ? " and its stored value is erased" : ""}.`
    : `${parts.join(" and ")} use ${token}. After deleting it they stay unresolved until you define it again.`;
}

/** "1 agent · 2 prompts": how many saved agents and prompts reference a variable (list rows). */
export function usageCounts(usage: { readonly agents: number; readonly prompts: number }): string {
  return `${usage.agents} agent${usage.agents === 1 ? "" : "s"} · ${usage.prompts} prompt${usage.prompts === 1 ? "" : "s"}`;
}

/** The token a variable is written as. */
export const tokenOf = (v: { readonly name: string; readonly secret: boolean }): string => (v.secret ? `{{secret.${v.name}}}` : `{{${v.name}}}`);

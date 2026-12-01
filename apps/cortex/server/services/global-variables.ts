/**
 * Global variables: the storage behind `{{name}}` and `{{secret.NAME}}` tokens that no agent declares.
 *
 * - Plain values live in `cortex_variables` and enter the resolver as the `global` scope
 *   ({@link globalVariableScope}), after an agent's own definitions and before the built-ins.
 * - A secret's value is sealed in the per-user key store (`provider-key-store.ts`, AES-256-GCM with the id
 *   as AAD, no new crypto) under `variable:<NAME>`. It is write-only through the API ({@link toVariableView}),
 *   is never resolved by `resolveTemplate` (a resolved config is persisted), and is substituted only by
 *   {@link revealSecrets} on the config handed to a build, which also registers the value for event
 *   scrubbing (`secret-scrub.ts`).
 *
 * The database is registered once at server start ({@link useVariableDatabase}); with none registered
 * (tests, export tools) there are no globals and nothing resolves from here. Nothing here throws.
 */
import {
  deleteVariable,
  getVariable,
  insertVariable,
  listVariables,
  updateVariable,
  validateVariableInput,
  type VariableInput,
  type VariableRow,
  type VariableView,
} from "../db/variable-queries.js";
import type { CortexDb } from "../db/toolset-queries.js";
import { cortexLog } from "../cortex-log.js";
import { builtinScope, type BuiltinContext } from "./builtin-variables.js";
import { installedProviderKeyStore } from "./provider-key-store.js";
import { resolveLaunchPayload, resolveSecretTokens, unresolvedMessage, type VariableDef, type VariableScope } from "./resolve-template.js";
import { registerRevealedSecrets } from "./secret-scrub.js";
import type { GlobalSnapshotEntry } from "./variable-usage.js";

let source: CortexDb | null = null;

/** Register the database globals are read from (`null` unregisters). Called once at server start. */
export function useVariableDatabase(db: CortexDb | null): void {
  source = db;
}

/** Key-store id of a secret global. */
export const secretKeyId = (name: string): string => `variable:${name}`;

/** A variable as the API returns it: a secret carries `secret: true, set` and never its value. */
export function toVariableView(row: VariableRow, secretIsSet: boolean): VariableView {
  const { value, ...rest } = row;
  return row.secret ? { ...rest, set: secretIsSet } : { ...rest, value: value ?? "" };
}

/** Every global as the API returns it (no secret value). */
export function listVariableViews(db: CortexDb): VariableView[] {
  const keys = installedProviderKeyStore();
  return listVariables(db).map((r) => toVariableView(r, r.secret && keys?.secretMeta(secretKeyId(r.name)) != null));
}

export type VariableWrite = { ok: true; id: number; view: VariableView } | { ok: false; status: 400 | 404 | 500; error: string };

/** Create a global (a secret's value is sealed in the key store, never written to the table). */
export function createVariable(db: CortexDb, input: VariableInput): VariableWrite {
  const v = validateVariableInput(input, undefined, listVariables(db).map((r) => r.name));
  if (!v.ok) return { ok: false, status: 400, error: v.error };
  const keys = installedProviderKeyStore();
  if (v.secret) {
    if (!keys) return { ok: false, status: 500, error: "secret storage is not available" };
    const put = keys.putSecret(secretKeyId(v.name), v.value ?? "");
    if (!put.ok) return { ok: false, status: 500, error: put.error.message };
  }
  const id = insertVariable(db, v, v.secret ? null : (v.value ?? ""));
  const row = getVariable(db, id);
  return row ? { ok: true, id, view: toVariableView(row, v.secret) } : { ok: false, status: 500, error: "variable was not saved" };
}

/** Update a global. A secret's `value`, when sent, replaces the sealed one; left out it keeps it. A rename moves the sealed value. */
export function editVariable(db: CortexDb, id: number, input: VariableInput): VariableWrite {
  const current = getVariable(db, id);
  if (!current) return { ok: false, status: 404, error: "variable not found" };
  const v = validateVariableInput(input, current, listVariables(db).filter((r) => r.id !== id).map((r) => r.name));
  if (!v.ok) return { ok: false, status: 400, error: v.error };
  const keys = installedProviderKeyStore();
  if (current.secret) {
    if (!keys) return { ok: false, status: 500, error: "secret storage is not available" };
    const oldId = secretKeyId(current.name);
    const newValue = v.value ?? keys.getSecret(oldId);
    if (newValue === undefined) return { ok: false, status: 400, error: "the stored secret cannot be read; send a new value" };
    const put = keys.putSecret(secretKeyId(v.name), newValue);
    if (!put.ok) return { ok: false, status: 500, error: put.error.message };
    if (v.name !== current.name) keys.removeSecret(oldId);
  }
  updateVariable(db, id, v, v.value);
  const row = getVariable(db, id);
  return row ? { ok: true, id, view: toVariableView(row, current.secret) } : { ok: false, status: 500, error: "variable was not saved" };
}

/** Delete a global (and a secret's sealed value). False when the id is unknown. */
export function removeVariable(db: CortexDb, id: number): boolean {
  const current = getVariable(db, id);
  if (!current) return false;
  if (current.secret) installedProviderKeyStore()?.removeSecret(secretKeyId(current.name));
  return deleteVariable(db, id);
}

/**
 * The `global` scope: every plain global as a snapshot taken now (so a resolve is consistent and costs
 * one query). Secrets are never in it.
 */
export function globalVariableScope(db: CortexDb | null = source): VariableScope {
  const plain = new Map<string, VariableRow>();
  if (db) for (const r of listVariables(db)) if (!r.secret && r.value !== null) plain.set(r.name, r);
  return {
    id: "global",
    lookup: (name) => {
      const r = plain.get(name);
      return r === undefined ? undefined : { value: r.value ?? "", type: r.type };
    },
  };
}

/** The scope chain after an agent's own definitions: global variables, then built-ins. */
export function runtimeScopes(ctx: Omit<BuiltinContext, "now"> & { now?: Date }, db: CortexDb | null = source): VariableScope[] {
  return [globalVariableScope(db), builtinScope({ ...ctx, now: ctx.now ?? new Date() })];
}

/** Name, type and secret flag of every global (never a value), for {@link describeVariableUse}. */
export function globalsSnapshot(db: CortexDb | null = source): GlobalSnapshotEntry[] {
  return db ? listVariables(db).map((r) => ({ name: r.name, type: r.type, secret: r.secret })) : [];
}

export { unresolvedMessage, type VariableDef };

/**
 * Resolve a desk-run launch payload: supplied `variableValues`, the launch's own `variables` defaults,
 * global variables, then built-ins (`{{agentName}}` and `{{workspace}}` come from the payload).
 * `{{secret.*}}` stays literal and is reported unresolved: the resolved payload is snapshotted
 * (`launchParamsJson`) for Rerun, so a secret is only ever substituted at the MCP funnel, in memory.
 */
export const resolveLaunch = <
  T extends { variables?: VariableDef[]; variableValues?: Record<string, string | number>; agentName?: string; workspace?: string },
>(
  payload: T,
) => resolveLaunchPayload(payload, runtimeScopes({ agentName: payload.agentName, workspace: payload.workspace }));

/** Names of the secret globals that are set (for the "referenced but not set" check). */
export function secretNames(db: CortexDb | null = source): string[] {
  return db ? listVariables(db).filter((r) => r.secret).map((r) => r.name) : [];
}

/** The MCP server settings that may hold a `{{secret.NAME}}`: how it is launched or reached, never its identity. */
const MCP_SECRET_FIELDS = ["command", "args", "env", "headers", "url"] as const;

/**
 * `servers` with `{{secret.NAME}}` substituted in each server's command, args, env, headers and URL.
 * The one place a secret reaches an agent: called by the build funnel (`cortexAgentBuilder`) so chat,
 * desk runs, gateway and channel agents all get it, and never by an export. In memory only; unknown or
 * unreadable secrets stay literal and are logged by name (never value).
 */
export function revealMcpSecrets<S extends Record<string, unknown>>(servers: readonly S[] | undefined): S[] | undefined {
  if (servers === undefined) return undefined;
  return servers.map((s) => {
    const picked: Record<string, unknown> = {};
    for (const f of MCP_SECRET_FIELDS) if (s[f] !== undefined) picked[f] = s[f];
    if (Object.keys(picked).length === 0) return s;
    const { value, unresolved } = revealSecrets(picked);
    if (unresolved.length > 0) cortexLog("warn", "variables", `MCP server "${String(s.name)}" references secret(s) that are not set`, { secrets: unresolved });
    return { ...s, ...value };
  });
}

/**
 * Substitute `{{secret.NAME}}` in `input` from the sealed store, IN MEMORY, for a build. Registers every
 * revealed value for event scrubbing. Call it only on a config that is handed straight to a build and
 * never stored, logged or returned; unreadable or unknown secrets stay literal and come back in `unresolved`.
 */
export function revealSecrets<T>(input: T): { value: T; unresolved: string[] } {
  const keys = installedProviderKeyStore();
  const known = new Set(secretNames());
  const r = resolveSecretTokens(input, (name) => (known.has(name) ? keys?.getSecret(secretKeyId(name)) : undefined));
  registerRevealedSecrets(r.revealed);
  return { value: r.value, unresolved: r.unresolved };
}

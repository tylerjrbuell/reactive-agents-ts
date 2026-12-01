/**
 * Server-authoritative template resolver for Cortex parameterized runs.
 *
 * Pure. Substitutes `{{token}}` in every string leaf of a JSON-ish value through a layered chain:
 * supplied values, per-variable defaults, then injected {@link VariableScope}s (global variables,
 * built-ins). The `secret.` namespace never resolves in {@link resolveTemplate} (its output is
 * persisted); only {@link resolveSecretTokens} substitutes it, in memory at build time. This is the
 * SINGLE resolver — the UI delegates to it via `POST /api/template/resolve`; there is no client twin.
 */

export type VariableType = "string" | "number" | "enum" | "multiline";

/**
 * A template variable. `{{name}}` tokens resolve against these.
 *
 * NOTE: `type`, `enumValues`, and `secret` are UI metadata — the launch modal renders inputs by
 * `type`/`enumValues`. This resolver enforces none of them: it substitutes purely by `name` and
 * treats the `secret.` token namespace (not this flag) as never-resolved.
 */
export interface VariableDef {
  name: string;
  /** UI metadata: controls which input widget the launch modal renders. */
  type: VariableType;
  description?: string;
  default?: string | number;
  required: boolean;
  /** UI metadata: option list rendered when `type === "enum"`. */
  enumValues?: string[];
  /** Metadata only; secrets are identified by the `secret.` name prefix. */
  secret?: boolean;
}

/** A value a {@link VariableScope} supplies, with the type its definition declared (UI metadata). */
export interface ScopeEntry {
  readonly value: string | number;
  readonly type?: VariableType | undefined;
}

/**
 * One layer of the resolver's chain: a pure lookup by token name. The server composes
 * `[globalScope, builtinScope]` after the agent's own definitions, so a new layer (workspace,
 * per-user, per-environment) is one more entry, never a change to the resolver.
 */
export interface VariableScope {
  /** Reported in {@link ResolveResult.resolvedFrom} (`global`, `builtin`, ...). */
  readonly id: string;
  /** The entry for `name`, or undefined when this scope does not define it. Must not throw. */
  readonly lookup: (name: string) => ScopeEntry | undefined;
}

/** Where a token's value came from: the caller (`supplied`), the agent's definition (`default`), or a scope id. */
export type ResolvedFrom = string;

export interface ResolveResult<T> {
  value: T;
  unresolved: string[];
  /** Token name to where its value came from. Only tokens that resolved appear. */
  resolvedFrom: Record<string, ResolvedFrom>;
  /** Declared type of the tokens a scope satisfied (a global's `enum` / `number` / ...). */
  resolvedTypes: Record<string, VariableType>;
}

const TOKEN = /\{\{\s*([\w.]+)\s*\}\}/g;

/** Extract deduped `{{token}}` names from a string, excluding the `secret.` namespace. */
export function scanTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const name = m[1]!;
    if (name.startsWith("secret.")) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

interface Ctx {
  readonly byName: Map<string, VariableDef>;
  readonly values: Readonly<Record<string, string | number>>;
  readonly scopes: readonly VariableScope[];
  readonly unresolved: Set<string>;
  readonly resolvedFrom: Record<string, ResolvedFrom>;
  readonly resolvedTypes: Record<string, VariableType>;
}

/**
 * Value for one token, in precedence order: supplied value, the agent definition's default, then each
 * scope in turn. `secret.` tokens are never resolved here: they stay literal and are reported
 * unresolved, so a resolved config that is persisted can never hold a secret.
 */
function lookupToken(name: string, ctx: Ctx): string | undefined {
  if (name.startsWith("secret.")) return undefined;
  const def = ctx.byName.get(name);
  const supplied = Object.hasOwn(ctx.values, name) ? ctx.values[name] : undefined;
  if (supplied != null) {
    ctx.resolvedFrom[name] = "supplied";
    return String(supplied);
  }
  if (def?.default != null) {
    ctx.resolvedFrom[name] = "default";
    return String(def.default);
  }
  for (const scope of ctx.scopes) {
    const hit = scope.lookup(name);
    if (hit === undefined) continue;
    ctx.resolvedFrom[name] = scope.id;
    if (hit.type !== undefined) ctx.resolvedTypes[name] = hit.type;
    return String(hit.value);
  }
  return undefined;
}

function resolveString(text: string, ctx: Ctx): string {
  return text.replace(TOKEN, (_full, name: string) => {
    const found = lookupToken(name, ctx);
    if (found !== undefined) return found;
    const def = ctx.byName.get(name);
    if (!name.startsWith("secret.") && def !== undefined && def.required === false) return "";
    ctx.unresolved.add(name);
    return `{{${name}}}`;
  });
}

function walk(node: unknown, ctx: Ctx): unknown {
  if (typeof node === "string") return resolveString(node, ctx);
  if (Array.isArray(node)) return node.map((n) => walk(n, ctx));
  if (node !== null && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(node as Record<string, unknown>)) {
      out[k] = walk(val, ctx);
    }
    return out;
  }
  return node;
}

/**
 * Substitute `{{token}}` placeholders in every string leaf of `input`.
 *
 * Precedence (first hit wins): supplied `values` > the agent's own `variables` default > `scopes` in
 * order (the server passes global variables, then built-ins) > unresolved.
 *
 * @param input     - Any JSON-ish value; non-string leaves are passed through unchanged.
 * @param variables - Variable definitions keyed by `name`. Only `name`, `default`, and
 *                    `required` affect resolution; `type`/`enumValues`/`secret` are ignored.
 * @param values    - Caller-supplied overrides. A supplied value **always** wins over
 *                    `default`, including falsy values (`0`, `""`): only a missing key falls through.
 * @param scopes    - Extra lookup layers consulted after the agent's definitions. Optional, so every
 *                    existing call keeps its behaviour.
 * @returns `{ value, unresolved, resolvedFrom, resolvedTypes }`. `unresolved` lists every token that
 *          could not be substituted (missing required variable, unknown token, or `secret.` namespace);
 *          those stay literal (`{{token}}`) in the output.
 */
export function resolveTemplate<T>(
  input: T,
  variables: readonly VariableDef[],
  values: Readonly<Record<string, string | number>>,
  scopes: readonly VariableScope[] = [],
): ResolveResult<T> {
  const ctx: Ctx = {
    byName: new Map(variables.map((v) => [v.name, v])),
    values,
    scopes,
    unresolved: new Set(),
    resolvedFrom: {},
    resolvedTypes: {},
  };
  const value = walk(input, ctx) as T;
  return { value, unresolved: [...ctx.unresolved], resolvedFrom: ctx.resolvedFrom, resolvedTypes: ctx.resolvedTypes };
}

/**
 * Substitute ONLY `{{secret.NAME}}` tokens, in every string leaf of `input`, from `lookup` (called with
 * `NAME`). The one place a secret becomes a value: call it in memory, at the last moment, on the
 * config handed to a build, never on anything stored, logged or returned. A token `lookup` cannot
 * satisfy stays literal and is listed in `unresolved` (as `secret.NAME`). `revealed` holds every
 * substituted value so the caller can register it for event scrubbing.
 */
export function resolveSecretTokens<T>(
  input: T,
  lookup: (name: string) => string | undefined,
): { value: T; unresolved: string[]; revealed: string[] } {
  const unresolved = new Set<string>();
  const revealed = new Set<string>();
  const visit = (node: unknown): unknown => {
    if (typeof node === "string") {
      return node.replace(TOKEN, (full, name: string) => {
        if (!name.startsWith("secret.")) return full;
        const v = lookup(name.slice("secret.".length));
        if (v === undefined) {
          unresolved.add(name);
          return full;
        }
        revealed.add(v);
        return v;
      });
    }
    if (Array.isArray(node)) return node.map(visit);
    if (node !== null && typeof node === "object") {
      return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, visit(v)]));
    }
    return node;
  };
  return { value: visit(input) as T, unresolved: [...unresolved], revealed: [...revealed] };
}

/**
 * Rename plain `{{name}}` tokens in every string leaf of `input` (same token grammar as the resolver).
 * Used by imports: a variable saved under another name, or mapped to an existing global, makes the imported
 * text follow it. `secret.` tokens and names not in `rename` are left exactly as written.
 */
export function rewriteTokens<T>(input: T, rename: ReadonlyMap<string, string>): T {
  if (rename.size === 0) return input;
  const visit = (node: unknown): unknown => {
    if (typeof node === "string") {
      return node.replace(TOKEN, (full, name: string) => {
        const to = name.startsWith("secret.") ? undefined : rename.get(name);
        return to === undefined ? full : `{{${to}}}`;
      });
    }
    if (Array.isArray(node)) return node.map(visit);
    if (node !== null && typeof node === "object") {
      return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, visit(v)]));
    }
    return node;
  };
  return visit(input) as T;
}

/**
 * The launch error for tokens that did not resolve. A `secret.NAME` token is called out on its own:
 * secrets are substituted only in MCP server settings, never in an agent's prompt or other fields
 * (what the model sees is recorded in events).
 */
export function unresolvedMessage(unresolved: readonly string[]): string {
  const secrets = unresolved.filter((n) => n.startsWith("secret."));
  const rest = unresolved.filter((n) => !n.startsWith("secret."));
  const parts: string[] = [];
  if (rest.length > 0) parts.push(`Unresolved template variable(s): ${rest.join(", ")}`);
  if (secrets.length > 0) {
    parts.push(`Secret(s) used outside MCP server settings: ${secrets.map((s) => `{{${s}}}`).join(", ")} (secrets resolve only in an MCP server's env, headers, args and URL)`);
  }
  return parts.join(". ");
}

const VARIABLE_TYPES: readonly VariableType[] = ["string", "number", "enum", "multiline"];

/**
 * Narrows an untyped `variables` list (request body) to {@link VariableDef}s.
 * Only `name` is load-bearing for resolution, so entries without a non-empty
 * name are dropped and the UI metadata is normalised (unknown `type` → `"string"`,
 * non-`true` `required` → `false`). `undefined` when nothing survives.
 */
export function parseVariableDefs(raw: unknown): VariableDef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: VariableDef[] = [];
  for (const x of raw) {
    if (!x || typeof x !== "object" || Array.isArray(x)) continue;
    const o = x as Record<string, unknown>;
    if (typeof o.name !== "string" || o.name.trim() === "") continue;
    const type = VARIABLE_TYPES.find((t) => t === o.type) ?? "string";
    const enumValues = Array.isArray(o.enumValues)
      ? o.enumValues.filter((v): v is string => typeof v === "string")
      : undefined;
    out.push({
      name: o.name,
      type,
      required: o.required === true,
      ...(typeof o.description === "string" ? { description: o.description } : {}),
      ...(typeof o.default === "string" || typeof o.default === "number" ? { default: o.default } : {}),
      ...(enumValues ? { enumValues } : {}),
      ...(typeof o.secret === "boolean" ? { secret: o.secret } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Resolve a Cortex launch payload: pull `variables`/`variableValues` out, resolve
 * `{{tokens}}` in everything else (supplied, defaults, then `scopes`), and return
 * the cleaned payload (no variables/variableValues keys) + unresolved tokens.
 */
export function resolveLaunchPayload<
  T extends {
    variables?: VariableDef[];
    variableValues?: Record<string, string | number>;
  },
>(
  payload: T,
  scopes: readonly VariableScope[] = [],
): ResolveResult<Omit<T, "variables" | "variableValues">> {
  const { variables, variableValues, ...rest } = payload;
  return resolveTemplate(
    rest as Omit<T, "variables" | "variableValues">,
    variables ?? [],
    variableValues ?? {},
    scopes,
  );
}

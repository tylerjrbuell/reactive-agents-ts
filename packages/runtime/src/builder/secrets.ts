/**
 * Secret slots in an `AgentConfig`: where a secret may sit and what it is named.
 *
 * One home for both directions, so they cannot drift apart:
 * - {@link redactSecrets} (export) replaces each secret with an env reference
 *   named after where it sits. The TypeScript printer (`config-source.ts`) and
 *   the Agent Spec export (`agent-spec.ts`) both use it.
 * - {@link resolveEnvRefs} (import) reads a reference only when its name is the
 *   one the export would have written for that position, or a name the caller
 *   allowed. A file therefore cannot read an arbitrary environment variable.
 *
 * A secret is:
 * - every MCP `env` value (named after its key) and `headers` value
 *   (`<HINT>_<SERVER>_<HEADER>`);
 * - any string under a key that matches {@link isSecretKey} (`apiKey`,
 *   `clientSecret`, `privateKey`, `token`, `password`, ...);
 * - a URL with userinfo or a credential-looking query parameter (the whole URL);
 * - an MCP stdio arg that holds a secret: the value after `--api-key`, the
 *   value part of `--token=...`, or a string with a known key prefix (`sk-`,
 *   `ghp_`, `xoxb-`, ...);
 * - any other string of an MCP server (a positional arg, the endpoint) that
 *   contains one of that server's secret values ({@link mcpSecretValues}): a
 *   caller that substitutes one secret into several places (Cortex resolves
 *   `{{secret.NAME}}` at build time) leaks it through none of them;
 * - a {@link redactedMarker} that `toConfig()` wrote earlier.
 *
 * `toConfig()` uses {@link redactMcpServer}: the same slots, filled with
 * `[redacted:NAME]` markers instead of references, so the `AgentConfig` it
 * returns never holds a revealed MCP secret.
 */

/** Records keyed by user names (tools, models): never treated as secrets. */
const NAME_KEYED_RECORDS: ReadonlySet<string> = new Set(["riskLevels", "maxCallsPerTool", "pricingRegistry"]);
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SECRET_KEY = /secret|passw(or)?d|token|credential|(private|api|access|signing|encryption)[_-]?key|^key$/i;
/** A flag whose value is a reference, not the secret itself (`--token-file`, `--key-id`). */
const NON_SECRET_FLAG = /(file|path|dir|env|id|name|type|url)$/i;
const SECRET_QUERY_PARAM = /token|key|secret|passw(or)?d|auth|sig|credential/i;
const KEY_PREFIX = /^(sk-|sk_|rk_|pk_live_|ghp_|gho_|ghs_|ghu_|github_pat_|glpat-|xox[abposr]-|AKIA|AIza|hf_|npm_)[A-Za-z0-9_-]{6,}/;
const FLAG = /^--?([A-Za-z][\w-]*)$/;
const FLAG_WITH_VALUE = /^(--?([A-Za-z][\w-]*)=)(.+)$/;

/** A reference to an environment variable: `name`, and a literal `prefix` put before its value. */
export interface EnvRefSpec {
  readonly name: string;
  readonly prefix?: string;
}

/** Builds the reference value written in place of a secret. */
export type ToEnvRef = (name: string, prefix?: string) => unknown;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** Upper snake case, safe as a `process.env.NAME` identifier. */
export const envName = (parts: readonly string[]): string => {
  const name = parts
    .join("_")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return /^[0-9]/.test(name) ? `_${name}` : name || "SECRET";
};

/** An env-var name that is already a valid identifier is kept as written. */
const envKeyName = (key: string): string => (IDENTIFIER.test(key) ? key : envName([key]));

/**
 * True when a config key holds a secret string: it contains `secret`,
 * `password`, `token` or `credential`, or ends in `apiKey`, `privateKey`,
 * `accessKey`, ... (`api_key` and `PRIVATE_KEY` too), or is exactly `key`.
 */
export const isSecretKey = (key: string): boolean => SECRET_KEY.test(key);

const isSecretFlag = (flag: string): boolean => isSecretKey(flag) && !NON_SECRET_FLAG.test(flag);

/** True when a string is an http(s)/ws(s) URL that carries userinfo or a credential-looking query parameter. */
export const urlHasCredentials = (value: string): boolean => {
  if (!/^(https?|wss?):\/\/\S+$/i.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password) return true;
  for (const key of url.searchParams.keys()) if (SECRET_QUERY_PARAM.test(key)) return true;
  return false;
};

/** The URL without userinfo and without credential-looking query parameters. */
export const stripUrlCredentials = (value: string): string => {
  if (!urlHasCredentials(value)) return value;
  const url = new URL(value);
  url.username = "";
  url.password = "";
  for (const key of [...url.searchParams.keys()]) if (SECRET_QUERY_PARAM.test(key)) url.searchParams.delete(key);
  return url.toString();
};

/**
 * Name of the secret in stdio arg `i`: `<HINT>_<FLAG>` for `--flag=value`
 * (`prefix` is the `--flag=` part) or for the value after a secret flag,
 * else `<HINT>_ARG_<i>`. Export and import call it with the same inputs.
 */
const argSecretName = (args: readonly unknown[], i: number, hint: readonly string[], prefix: string | undefined): string => {
  const inline = prefix ? FLAG.exec(prefix.slice(0, -1)) : null;
  if (inline?.[1]) return envName([...hint, inline[1]]);
  const prev = args[i - 1];
  const flag = typeof prev === "string" ? FLAG.exec(prev) : null;
  if (flag?.[1] && isSecretFlag(flag[1])) return envName([...hint, flag[1]]);
  return envName([...hint, "ARG", String(i)]);
};

const redactArgs = (args: readonly unknown[], hint: readonly string[], toRef: ToEnvRef, known: readonly string[] = []): unknown[] =>
  args.map((arg, i) => {
    if (typeof arg !== "string") return arg;
    const inline = FLAG_WITH_VALUE.exec(arg);
    if (inline?.[1] && inline[2] && inline[3] && isSecretFlag(inline[2])) return toRef(argSecretName(args, i, hint, inline[1]), inline[1]);
    const prev = args[i - 1];
    const flag = typeof prev === "string" ? FLAG.exec(prev) : null;
    const afterSecretFlag = !!flag?.[1] && isSecretFlag(flag[1]) && !arg.startsWith("-");
    return afterSecretFlag || KEY_PREFIX.test(arg) || holdsSecret(arg, known) ? toRef(argSecretName(args, i, hint, undefined)) : arg;
  });

/** Shortest value matched by content: shorter env values (`"1"`, `"true"`) are settings, and would match everywhere. */
const SECRET_VALUE_MIN = 8;
const REDACTED_MARKER = /\[redacted(:[A-Za-z0-9_$]+)?\]/;

/**
 * The marker `toConfig()` writes in place of an MCP secret: `[redacted:NAME]`
 * (after the literal `prefix`, such as `--token=`). `NAME` is the variable an
 * export would name the slot after. A marker is never a usable value; the
 * exports turn it back into an env reference.
 */
export const redactedMarker: ToEnvRef = (name, prefix) => `${prefix ?? ""}[redacted:${name}]`;

/** True when `value` contains a {@link redactedMarker} or one of `known`. */
const holdsSecret = (value: string, known: readonly string[]): boolean =>
  REDACTED_MARKER.test(value) || known.some((k) => value.includes(k) || value.includes(encodeURIComponent(k)));

const isMcpServer = (v: Record<string, unknown>): boolean => typeof v["command"] === "string" || typeof v["endpoint"] === "string";

/**
 * The secret values one MCP server record carries: its `env` and `headers`
 * values, its secret stdio args (see {@link redactSecrets}), and the userinfo
 * and credential query values of its endpoint. Values shorter than 8
 * characters are left out. A record that is not an MCP server has none.
 */
export const mcpSecretValues = (server: unknown): readonly string[] => {
  if (!isRecord(server) || !isMcpServer(server)) return [];
  const out: string[] = [];
  for (const key of ["env", "headers"] as const) {
    const rec = server[key];
    if (isRecord(rec)) for (const v of Object.values(rec)) if (typeof v === "string") out.push(v);
  }
  const args = server["args"];
  if (Array.isArray(args) && typeof server["command"] === "string") {
    const marked = redactArgs(args, [], (_name, prefix) => ({ prefix }));
    marked.forEach((m, i) => {
      const arg = args[i];
      if (typeof arg === "string" && m !== arg && isRecord(m)) out.push(typeof m["prefix"] === "string" ? arg.slice(m["prefix"].length) : arg);
    });
  }
  const endpoint = server["endpoint"];
  if (typeof endpoint === "string" && URL.canParse(endpoint)) {
    const url = new URL(endpoint);
    out.push(decodeURIComponent(url.username), decodeURIComponent(url.password));
    for (const [k, v] of url.searchParams) if (SECRET_QUERY_PARAM.test(k)) out.push(v);
  }
  return [...new Set(out.filter((v) => v.length >= SECRET_VALUE_MIN))];
};

/**
 * An MCP endpoint safe to show: no userinfo, no credential query parameters
 * ({@link stripUrlCredentials}), and every other occurrence of one of the
 * server's secret values (a token in the path) replaced with `[redacted]`.
 */
export const maskMcpEndpoint = (server: unknown): string | undefined => {
  if (!isRecord(server) || typeof server["endpoint"] !== "string") return undefined;
  let url = stripUrlCredentials(server["endpoint"]);
  for (const v of mcpSecretValues(server)) url = url.split(v).join("[redacted]").split(encodeURIComponent(v)).join("[redacted]");
  return url;
};

/**
 * One MCP server as `toConfig()` returns it: every secret slot of
 * {@link redactSecrets} holds a {@link redactedMarker} instead of the value,
 * the endpoint is {@link maskMcpEndpoint}, and the code-only `auth` object
 * (OAuth client secret, private key) and `tokenStore` are dropped (`auth:
 * false` stays). Names, commands, keys and non-secret args stay, so the
 * config still shows what the agent connects to.
 */
export const redactMcpServer = (server: unknown): unknown => {
  if (!isRecord(server)) return server;
  const { auth, tokenStore: _store, ...rest } = server;
  const out = redactSecrets(rest, ["MCP"], redactedMarker) as Record<string, unknown>;
  const endpoint = maskMcpEndpoint(rest);
  if (endpoint !== undefined) out["endpoint"] = endpoint;
  if (auth === false) out["auth"] = false;
  return out;
};

const childHint = (value: Record<string, unknown>, hint: readonly string[]): readonly string[] => {
  const own = typeof value["name"] === "string" ? [value["name"]] : typeof value["path"] === "string" ? [value["path"]] : [];
  return [...hint, ...own];
};

/**
 * Replace secret strings with env references. `hint` collects context for the
 * variable name (method, then the nearest `name` or `path` field). `toRef`
 * builds the reference value from the variable name.
 *
 * MCP `env` values become a reference to the same key, MCP `headers` values to
 * `<HINT>_<SERVER>_<HEADER>`, secret-keyed strings and credential-bearing URLs
 * to an upper-snake name built from where they sit (a gateway webhook `secret`
 * on `/hook` becomes `GATEWAY_HOOK_SECRET`), and secret stdio args to
 * `<HINT>_<SERVER>_<FLAG>` (or `..._ARG_<index>` for a bare key).
 */
export const redactSecrets = (value: unknown, hint: readonly string[], toRef: ToEnvRef): unknown => {
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, hint, toRef));
  if (!isRecord(value)) return value;
  const h = childHint(value, hint);
  const stdio = typeof value["command"] === "string";
  const mcp = isMcpServer(value);
  const known = mcp ? mcpSecretValues(value) : [];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "env" && isRecord(v)) out[k] = mapStrings(v, (key) => toRef(envKeyName(key)));
    else if (k === "headers" && isRecord(v)) out[k] = mapStrings(v, (key) => toRef(envName([...h, key])));
    else if (k === "args" && stdio && Array.isArray(v)) out[k] = redactArgs(v, h, toRef, known);
    else if (typeof v === "string" && (isSecretKey(k) || urlHasCredentials(v) || (mcp && k !== "name" && holdsSecret(v, known))))
      out[k] = toRef(envName([...h, k]));
    else if (NAME_KEYED_RECORDS.has(k)) out[k] = v;
    else out[k] = redactSecrets(v, h, toRef);
  }
  return out;
};

const mapStrings = (rec: Record<string, unknown>, ref: (key: string) => unknown): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) out[k] = typeof v === "string" ? ref(k) : v;
  return out;
};

/** Context for {@link resolveEnvRefs}. The arrays and set are filled in as references resolve. */
export interface ResolveEnvContext {
  /** Environment to read. */
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  /** Names the caller allows anywhere, beyond the per-position names. */
  readonly allow: ReadonlySet<string>;
  /** Reads a reference value; `undefined` when the value is not one. */
  readonly readRef: (value: unknown) => EnvRefSpec | undefined;
  /** Unset names, and refused names with the reason. */
  readonly missing: string[];
  /** Names that were read. */
  readonly resolved: Set<string>;
}

/**
 * Resolve one reference whose position allows the name `expected` (or none):
 * the value with its prefix, or `undefined` (recorded in `ctx.missing`) when
 * the name is refused or unset.
 */
export const resolveEnvRef = (ref: EnvRefSpec, expected: string | undefined, ctx: ResolveEnvContext): string | undefined => {
  if (ref.name !== expected && !ctx.allow.has(ref.name)) {
    ctx.missing.push(
      expected
        ? `${ref.name} (refused: this field reads ${expected}; pass allowEnv to permit another name)`
        : `${ref.name} (refused: no secret is read here; pass allowEnv to permit it)`,
    );
    return undefined;
  }
  const value = ctx.env?.[ref.name];
  if (value === undefined) {
    ctx.missing.push(ref.name);
    return undefined;
  }
  ctx.resolved.add(ref.name);
  return `${ref.prefix ?? ""}${value}`;
};

/**
 * Inverse of {@link redactSecrets}: replace references from `ctx.env`.
 *
 * A reference resolves only when its name is the one `redactSecrets` writes
 * for that position (same `hint`), or is in `ctx.allow`. MCP `env` references
 * resolve only on a stdio server (a record with a `command`); they name any
 * variable, and a stdio server runs a local command anyway. Unresolved and
 * refused references are dropped (array items too) and recorded in
 * `ctx.missing`.
 */
export const resolveEnvRefs = (value: unknown, hint: readonly string[], ctx: ResolveEnvContext): unknown => {
  if (Array.isArray(value)) return value.map((v) => resolveEnvRefs(v, hint, ctx)).filter((v) => v !== undefined);
  const top = ctx.readRef(value);
  if (top) return resolveEnvRef(top, undefined, ctx);
  if (!isRecord(value)) return value;
  const h = childHint(value, hint);
  const stdio = typeof value["command"] === "string";
  const out: Record<string, unknown> = {};
  const put = (k: string, v: unknown): void => {
    if (v !== undefined) out[k] = v;
  };
  for (const [k, v] of Object.entries(value)) {
    if (k === "env" && isRecord(v)) put(k, resolveEntries(v, (key) => (stdio ? envKeyName(key) : undefined), ctx));
    else if (k === "headers" && isRecord(v)) put(k, resolveEntries(v, (key) => envName([...h, key]), ctx));
    else if (k === "args" && stdio && Array.isArray(v)) {
      const args = v.map((arg, i) => {
        const ref = ctx.readRef(arg);
        return ref ? resolveEnvRef(ref, argSecretName(v, i, h, ref.prefix), ctx) : resolveEnvRefs(arg, h, ctx);
      });
      put(k, args.filter((a) => a !== undefined));
    } else if (NAME_KEYED_RECORDS.has(k)) put(k, v);
    else {
      const ref = ctx.readRef(v);
      put(k, ref ? resolveEnvRef(ref, envName([...h, k]), ctx) : resolveEnvRefs(v, h, ctx));
    }
  }
  return out;
};

const resolveEntries = (
  rec: Record<string, unknown>,
  expected: (key: string) => string | undefined,
  ctx: ResolveEnvContext,
): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    const ref = ctx.readRef(v);
    const r = ref ? resolveEnvRef(ref, expected(k), ctx) : v;
    if (r !== undefined) out[k] = r;
  }
  return out;
};

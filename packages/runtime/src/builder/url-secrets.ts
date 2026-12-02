/**
 * Credentials planted in a URL: userinfo, a credential-named query parameter,
 * or a secret path segment (`https://host/v1/sk-abc123/mcp`, a webhook URL with
 * a token in its path). One rule, used by every config export
 * (`builder/secrets.ts` for `toConfig()`, `agentConfigToSource` and the Agent
 * Spec export) and exported so hosts (Cortex) reuse it instead of a copy.
 *
 * A URL cannot be read for "is this a secret", so the path check is a
 * deterministic heuristic, kept narrow so resource paths stay readable. A path
 * segment is secret when it:
 * - starts with a known key prefix (`sk-`, `ghp_`, `xoxb-`, `AKIA`, `AIza`, ...;
 *   {@link KEY_PREFIX}) or matches one of the shared log redaction patterns
 *   (`defaultRedactors` from `@reactive-agents/observability`);
 * - comes anywhere after a strong credential word segment (`token(s)`,
 *   `secret(s)`, `key(s)`, `api-key`/`apikey`, `access-token`, `bearer`,
 *   `password(s)`, `sig`, `signature(s)`, `webhook(s)`, `hooks`), whatever its
 *   shape, unless it is the final segment and names a transport (`sse`, `mcp`,
 *   `message(s)`, `stream`, `events`, `rpc`, `ws`): `/hooks/abc/def` redacts
 *   both, `/api/token/abcdef/sse` redacts `abcdef` and keeps `sse`. This fails
 *   closed, so `/v1/keys/list` loses `list`; an over-redacted export is
 *   acceptable, a leak is not. A credential word that ends the path
 *   (`/oauth/token`) is kept;
 * - comes after the ambiguous word `auth` and is not a plain lower-case word
 *   (`/auth/callback` keeps `callback`);
 * - is long and opaque: 20+ characters of letters, digits, `_` and `-`, mixing
 *   at least two of lower case, upper case and digits, and not made only of
 *   word-like parts. A part (split on `-` and `_`) is word-like when it is a
 *   word (`page`, `Page`, `camelCase`, `v2`), a number, or lower-case hex.
 *
 * The trade-off: UUIDs, Notion-style hex ids, commit SHAs, dated slugs
 * (`release-notes-2024-01-15`) and CamelCase names are kept when no credential
 * word comes before them. So these are missed: a token under 20 characters with
 * no key prefix and no credential word before it; a token made only of
 * lower-case hex or word-like parts with no credential word before it; a plain
 * lower-case word after `auth`; a secret that is itself the final segment after
 * a strong credential word and spelled like a transport name. Query
 * parameters are matched by name ({@link SECRET_QUERY_PARAM}), case-insensitive.
 * Everything here is pure.
 */
import { defaultRedactors } from "@reactive-agents/observability";

/** Query parameter names that carry credentials (substring match, case-insensitive). */
export const SECRET_QUERY_PARAM = /token|key|secret|passw(or)?d|auth|sig|credential/i;
/** Known API key prefixes. Also used for MCP stdio args (`builder/secrets.ts`). */
export const KEY_PREFIX = /^(sk-|sk_|rk_|pk_live_|ghp_|gho_|ghs_|ghu_|github_pat_|glpat-|xox[abposr]-|AKIA|AIza|hf_|npm_)[A-Za-z0-9_-]{6,}/;

/** The shared log redaction patterns without the `g` flag, so `test()` keeps no state. */
const SHARED_PATTERNS: readonly RegExp[] = defaultRedactors.map((r) => new RegExp(r.pattern.source, r.pattern.flags.replace("g", "")));
const URL_SHAPE = /^(https?|wss?):\/\/\S+$/i;
/** A final segment that names the transport, kept after a strong credential word. */
const TRANSPORT_SUFFIX = /^(sse|mcp|messages?|stream|events|rpc|ws)$/;
/** A segment that names a credential: every segment after it is redacted (bar a final {@link TRANSPORT_SUFFIX}). */
const STRONG_CREDENTIAL_SEGMENT = /^(tokens?|secrets?|keys?|api[-_]?keys?|bearer|access[-_]?tokens?|webhooks?|hooks|sig|signatures?|passwords?)$/i;
/** `auth` also starts ordinary routes (`/auth/callback`), so a plain word after it is kept. */
const AMBIGUOUS_CREDENTIAL_SEGMENT = /^auth$/i;
const PLAIN_WORD = /^[a-z]+(-[a-z]+)*$/;
const OPAQUE_SHAPE = /^[A-Za-z0-9_-]{20,}$/;
/** A word (`page`, `Page`, `camelCase`, `v2`), a number (`2024`, `3rd`), or lower-case hex. Linear: each upper-case letter starts a word. */
const WORD_LIKE_PART = /^([A-Z]?[a-z]+([A-Z][a-z]+)*\d*|\d+[a-z]*|[0-9a-f]+)$/;

/** Default text put in place of a secret path segment or query value. */
export const URL_SECRET_PLACEHOLDER = "[redacted]";

const isOpaque = (seg: string): boolean => {
  if (!OPAQUE_SHAPE.test(seg)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/].filter((r) => r.test(seg)).length;
  if (classes < 2) return false;
  return !seg.split(/[-_]/).every((part) => part === "" || WORD_LIKE_PART.test(part));
};

const isKeyShaped = (seg: string): boolean => KEY_PREFIX.test(seg) || SHARED_PATTERNS.some((p) => p.test(seg));

/** The indexes of the secret segments of `pathname` split on `/`. */
const secretSegments = (segments: readonly string[]): ReadonlySet<number> => {
  const out = new Set<number>();
  let afterAuth = false;
  let afterStrongWord = false;
  const last = segments.reduce((at, s, i) => (s !== "" ? i : at), -1);
  segments.forEach((seg, i) => {
    if (seg === "") return;
    // Fail closed: every segment after a strong credential word is redacted whatever its shape,
    // except a final transport suffix (`/sse`, `/mcp`, ...).
    const strongSecret = afterStrongWord && !(i === last && TRANSPORT_SUFFIX.test(seg));
    if (strongSecret || isKeyShaped(seg) || isOpaque(seg) || (afterAuth && !PLAIN_WORD.test(seg))) out.add(i);
    if (STRONG_CREDENTIAL_SEGMENT.test(seg)) afterStrongWord = true;
    if (AMBIGUOUS_CREDENTIAL_SEGMENT.test(seg)) afterAuth = true;
  });
  return out;
};

/** The path exactly as written in `value` (no percent-encoding), between the authority and `?`/`#`. */
const writtenPath = (value: string): string => {
  const rest = value.slice(value.indexOf("://") + 3);
  const at = rest.search(/[/\\?#]/);
  const fromPath = at < 0 ? "" : rest.slice(at);
  const end = fromPath.search(/[?#]/);
  return end < 0 ? fromPath : fromPath.slice(0, end);
};

/**
 * Each parsed path segment in the spelling the caller wrote, so an untouched
 * segment is not re-encoded (`{{name}}` stays `{{name}}`, not `%7B%7Bname%7D%7D`).
 * A written segment is used only when the parser reads it as exactly the parsed
 * one at the same index; otherwise (dot segments, backslashes) the parsed one is kept.
 */
const writtenSegments = (value: string, parsed: readonly string[]): readonly string[] => {
  const written = writtenPath(value).split("/");
  if (written.length !== parsed.length) return parsed;
  return parsed.map((seg, i) => {
    const raw = written[i] ?? seg;
    return raw === seg || (URL.canParse(`http://x/${raw}`) && new URL(`http://x/${raw}`).pathname === `/${seg}`) ? raw : seg;
  });
};

/** What a URL carries: its parsed form, secret path segment indexes, and credential query names. */
interface UrlSecrets {
  readonly url: URL;
  readonly segments: readonly string[];
  /** {@link segments} as the caller wrote them; used to rebuild the untouched parts. */
  readonly written: readonly string[];
  readonly secretSegments: ReadonlySet<number>;
  readonly secretParams: readonly string[];
  readonly userinfo: boolean;
}

const inspect = (value: string): UrlSecrets | undefined => {
  if (!URL_SHAPE.test(value) || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  const segments = url.pathname.split("/");
  const secretParams = [...new Set([...url.searchParams.keys()].filter((k) => SECRET_QUERY_PARAM.test(k)))];
  const found = { url, segments, written: writtenSegments(value, segments), secretSegments: secretSegments(segments), secretParams, userinfo: url.username !== "" || url.password !== "" };
  return found.userinfo || found.secretParams.length > 0 || found.secretSegments.size > 0 ? found : undefined;
};

/**
 * The URL rebuilt by hand, so the rest of it stays exactly as written (no
 * re-encoding of the placeholder or of other query values): userinfo removed,
 * secret segments replaced, and credential query values replaced (`"mask"`) or
 * the parameters removed (`"drop"`).
 */
const scrub = (found: UrlSecrets, placeholder: string, query: "mask" | "drop"): string => {
  const { url } = found;
  const path = found.written.map((s, i) => (found.secretSegments.has(i) ? placeholder : s)).join("/");
  const params = url.search === "" ? [] : url.search.slice(1).split("&").flatMap((part) => {
    const name = [...new URLSearchParams(part).keys()][0];
    if (name === undefined || !found.secretParams.includes(name)) return [part];
    const eq = part.indexOf("=");
    return query === "drop" ? [] : [eq < 0 ? part : `${part.slice(0, eq)}=${placeholder}`];
  });
  return `${url.protocol}//${url.host}${path}${params.length > 0 ? `?${params.join("&")}` : ""}${url.hash}`;
};

/** A percent-encoded URL part decoded without failing on a malformed escape (`URLSearchParams` never fails). */
const decodePart = (raw: string): string => new URLSearchParams(`v=${raw.replace(/[+&#]/g, encodeURIComponent)}`).get("v") ?? raw;

/** Result of {@link redactUrlSecrets}. */
export interface UrlSecretRedaction {
  /** The URL with its secrets replaced, or the input unchanged when it had none. */
  readonly value: string;
  /** True when the input carried a secret (userinfo, a credential query value, or a secret path segment). */
  readonly redacted: boolean;
}

/** Options for {@link redactUrlSecrets}. */
export interface RedactUrlSecretsOptions {
  /** Text put in place of each secret path segment and query value. Default `"[redacted]"`. */
  readonly placeholder?: string;
}

/**
 * Replace the secrets in an http(s) or ws(s) URL and keep the rest readable:
 * userinfo is removed, each secret path segment and each credential query
 * value becomes the placeholder (default `[redacted]`). See the module comment
 * for what counts as a secret. A string that is not such a URL is returned
 * unchanged.
 *
 * @param value - Any string; only URLs are changed.
 * @param options - The placeholder to write.
 * @returns The redacted URL and whether anything was replaced.
 *
 * @example
 * ```typescript
 * redactUrlSecrets("https://mcp.example/v1/sk-abc123/mcp?token=t0k&team=core");
 * // { value: "https://mcp.example/v1/[redacted]/mcp?token=[redacted]&team=core", redacted: true }
 * redactUrlSecrets("https://api.notion.com/v1/pages/59833787-2cf9-4fdf-8782-e53db20768a5");
 * // unchanged, redacted: false
 * ```
 */
export const redactUrlSecrets = (value: string, options: RedactUrlSecretsOptions = {}): UrlSecretRedaction => {
  const found = inspect(value);
  return found ? { value: scrub(found, options.placeholder ?? URL_SECRET_PLACEHOLDER, "mask"), redacted: true } : { value, redacted: false };
};

/** True when a string is an http(s)/ws(s) URL that carries userinfo, a credential-looking query parameter, or a secret path segment. */
export const urlHasCredentials = (value: string): boolean => inspect(value) !== undefined;

/**
 * The URL without userinfo and without credential-looking query parameters, and
 * with each secret path segment replaced by `[redacted]`. Used for the bare URL
 * an export writes next to the env reference that holds the real one.
 */
export const stripUrlCredentials = (value: string): string => {
  const found = inspect(value);
  return found ? scrub(found, URL_SECRET_PLACEHOLDER, "drop") : value;
};

/** The secret values a URL carries: decoded userinfo, credential query values and secret path segments. */
export const urlSecretValues = (value: string): readonly string[] => {
  const found = inspect(value);
  if (!found) return [];
  const { url } = found;
  const out = [decodePart(url.username), decodePart(url.password)];
  for (const [k, v] of url.searchParams) if (SECRET_QUERY_PARAM.test(k)) out.push(v);
  for (const i of found.secretSegments) out.push(decodePart(found.segments[i] ?? ""));
  return out.filter((v) => v !== "");
};

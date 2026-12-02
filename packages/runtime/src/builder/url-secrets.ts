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
 * - follows a credential word segment (`token`, `secret`, `key`, `apikey`,
 *   `auth`, `bearer`, `webhook`, `hooks`, `sig`, `signature`, `password`) and is
 *   not a plain lower-case word (`/auth/callback` keeps `callback`);
 * - is long and opaque: 20+ characters of letters, digits, `_` and `-`, mixing
 *   at least two of lower case, upper case and digits, and not made only of
 *   word-like parts. A part (split on `-` and `_`) is word-like when it is a
 *   word (`page`, `Page`, `camelCase`, `v2`), a number, or lower-case hex.
 *
 * The trade-off: UUIDs, Notion-style hex ids, commit SHAs, dated slugs
 * (`release-notes-2024-01-15`) and CamelCase names are kept, so a secret made
 * only of lower-case hex is caught only after a credential word. Query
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
const CREDENTIAL_SEGMENT = /^(tokens?|secrets?|keys?|api[-_]?keys?|auth|bearer|access[-_]?tokens?|webhooks?|hooks|sig|signatures?|passwords?)$/i;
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
  let afterCredentialWord = false;
  segments.forEach((seg, i) => {
    if (seg === "") return;
    if (isKeyShaped(seg) || isOpaque(seg) || (afterCredentialWord && !PLAIN_WORD.test(seg))) out.add(i);
    if (CREDENTIAL_SEGMENT.test(seg)) afterCredentialWord = true;
  });
  return out;
};

/** What a URL carries: its parsed form, secret path segment indexes, and credential query names. */
interface UrlSecrets {
  readonly url: URL;
  readonly segments: readonly string[];
  readonly secretSegments: ReadonlySet<number>;
  readonly secretParams: readonly string[];
  readonly userinfo: boolean;
}

const inspect = (value: string): UrlSecrets | undefined => {
  if (!URL_SHAPE.test(value) || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  const segments = url.pathname.split("/");
  const secretParams = [...new Set([...url.searchParams.keys()].filter((k) => SECRET_QUERY_PARAM.test(k)))];
  const found = { url, segments, secretSegments: secretSegments(segments), secretParams, userinfo: url.username !== "" || url.password !== "" };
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
  const path = found.segments.map((s, i) => (found.secretSegments.has(i) ? placeholder : s)).join("/");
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

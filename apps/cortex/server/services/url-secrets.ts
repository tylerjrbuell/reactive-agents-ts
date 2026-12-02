/**
 * Credentials planted in a URL, kept out of everything Cortex exports (agent code, the agent file, a
 * chat's JSON export, the stored prompt snapshot). A key can sit in the PATH as well as in the query
 * string or userinfo: an MCP server at `https://host/v1/sk-abc123/mcp`, a Slack-style webhook at
 * `https://hooks.example.com/services/T0/B0/<secret>`. Header values are already placeholders in the
 * framework's own export; a URL has no such rule, so this module supplies it.
 *
 * A URL cannot be read for "is this a secret", so the check is a deliberate heuristic, kept narrow so
 * ordinary paths survive (`/v1/mcp`, `/docs/api-reference-guide`):
 * - a segment shaped like a provider key (`sk-`, `pk-`, `ghp_`, `xoxb-`, `AKIA...`, `AIza...`);
 * - every segment after a credential word (`token`, `secret`, `apikey`, `auth`, `bearer`, `webhook(s)`);
 * - a long opaque segment: 20+ characters of letters, digits, `_` and `-` mixing at least two of
 *   lower case, upper case and digits (a lower-case kebab-case slug is not one).
 * A match becomes the placeholder `{{secret.URL_SECRET}}`: a name to define on the target, never a value.
 * Userinfo and credential query parameters are removed the same way. Pure.
 */
import type { BuildCortexAgentParams } from "./build-cortex-agent.js";

/** URL query parameters that carry credentials. */
export const SECRET_PARAM = /^(key|api[-_]?key|apikey|token|access[-_]?token|auth|authorization|secret|password|pwd|sig|signature|x-amz-signature)$/i;

/** What replaces a secret path segment, query value or userinfo. */
export const URL_SECRET_PLACEHOLDER = "{{secret.URL_SECRET}}";

const KEY_SHAPED = /^((sk|pk|rk|ghp|gho|ghu|ghs|glpat|hf|xox[abprs])[-_](?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{6,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})$/;
const CREDENTIAL_WORD = /^(tokens?|secrets?|api[-_]?keys?|auth|bearer|access[-_]?tokens?|webhooks?)$/i;
const OPAQUE = /^[A-Za-z0-9_-]{20,}$/;
/** A 40-character lower-case hex string is a git commit, not a key: ordinary in document URLs. */
const GIT_SHA = /^[0-9a-f]{40}$/;

function opaque(seg: string): boolean {
  if (!OPAQUE.test(seg) || GIT_SHA.test(seg)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/].filter((r) => r.test(seg)).length;
  return classes >= 2;
}

/** The path with each secret segment replaced; `undefined` when it had none. */
function redactPath(path: string): string | undefined {
  let changed = false;
  let afterCredentialWord = false;
  const out = path.split("/").map((raw) => {
    let seg = raw;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      /* keep the raw segment */
    }
    if (seg === "") return raw;
    const secret = afterCredentialWord || KEY_SHAPED.test(seg) || opaque(seg);
    if (CREDENTIAL_WORD.test(seg)) afterCredentialWord = true;
    if (!secret) return raw;
    changed = true;
    return URL_SECRET_PLACEHOLDER;
  });
  return changed ? out.join("/") : undefined;
}

/** `s` with its URL secrets replaced by placeholders, and whether any was. Not a URL (`http(s)://`): returned as is. */
export function redactUrlSecrets(s: string): { readonly value: string; readonly redacted: boolean } {
  const m = /^(https?:\/\/)([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(s);
  if (!m) return { value: s, redacted: false };
  const [, scheme = "", authority = "", path = "", query = "", fragment = ""] = m;
  let redacted = false;
  let auth = authority;
  const at = authority.lastIndexOf("@");
  if (at >= 0) {
    auth = authority.slice(at + 1);
    redacted = true;
  }
  const newPath = path === "" ? undefined : redactPath(path);
  if (newPath !== undefined) redacted = true;
  let q = query;
  if (query.length > 1) {
    const parts = query.slice(1).split("&").map((p) => {
      const eq = p.indexOf("=");
      const name = eq < 0 ? p : p.slice(0, eq);
      let decoded = name;
      try {
        decoded = decodeURIComponent(name);
      } catch {
        /* keep the raw name */
      }
      if (!SECRET_PARAM.test(decoded) || eq < 0) return p;
      redacted = true;
      return `${name}=${URL_SECRET_PLACEHOLDER}`;
    });
    q = `?${parts.join("&")}`;
  }
  return redacted ? { value: `${scheme}${auth}${newPath ?? path}${q}${fragment}`, redacted } : { value: s, redacted: false };
}

/**
 * The build params of an export with URL secrets replaced where Cortex holds a URL: a saved MCP server's
 * endpoint, a remote agent tool's URL, a document's source. `notes` names each place, for the export's
 * "not in the export" list (the value itself is never named).
 */
export function redactExportParams(params: BuildCortexAgentParams): { readonly params: BuildCortexAgentParams; readonly notes: readonly { readonly setting: string; readonly call: string; readonly detail: string }[] } {
  const notes: { setting: string; call: string; detail: string }[] = [];
  const note = (setting: string, call: string): void => {
    notes.push({ setting, call, detail: `The URL had a credential in it. The export has the placeholder ${URL_SECRET_PLACEHOLDER}; put the real value in on the target.` });
  };
  const mcpConfigs = params.mcpConfigs?.map((c) => {
    const r = typeof c.endpoint === "string" ? redactUrlSecrets(c.endpoint) : undefined;
    if (!r?.redacted) return c;
    note(`MCP server ${c.name} URL`, "withMCP");
    return { ...c, endpoint: r.value };
  });
  const agentTools = params.agentTools?.map((t) => {
    if (t.kind !== "remote") return t;
    const r = redactUrlSecrets(t.remoteUrl);
    if (!r.redacted) return t;
    note(`Remote agent ${t.toolName} URL`, "withRemoteAgent");
    return { ...t, remoteUrl: r.value };
  });
  const documents = params.documents?.map((d) => {
    const r = redactUrlSecrets(d.source);
    if (!r.redacted) return d;
    note(`Document source ${r.value}`, "withDocuments");
    return { ...d, source: r.value };
  });
  return {
    params: {
      ...params,
      ...(mcpConfigs ? { mcpConfigs } : {}),
      ...(agentTools ? { agentTools } : {}),
      ...(documents ? { documents } : {}),
    },
    notes,
  };
}

/**
 * Every string in `value` (deep) with URL secrets replaced; how many strings changed. Objects and arrays are
 * rebuilt, never mutated.
 */
export function redactUrlSecretsDeep(value: unknown): { readonly value: unknown; readonly count: number } {
  let count = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const r = redactUrlSecrets(v);
      if (r.redacted) count++;
      return r.value;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const out = walk(value);
  return { value: out, count };
}

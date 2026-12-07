// packages/llm-provider/src/ollama-endpoint.ts
//
// Single resolution point for "which Ollama am I talking to".
//
// The framework used to read `OLLAMA_ENDPOINT` at four independent sites (the
// provider base URL, the capability probe, the build-time connection check, the
// calibration runner's `OLLAMA_BASE`). Ollama's own CLI and docs use
// `OLLAMA_HOST`, so an app that set the canonical name was silently ignored and
// every one of those sites quietly fell back to localhost — which, inside a
// container, is nothing at all. The visible symptom was never "wrong endpoint":
// the capability probe failed, the conservative 2048-ctx / dialect-"none"
// fallback took over, and `.withStrictValidation()` failed the build with a
// message about the MODEL (2026-07-22, found dogfooding FORGE, whose Docker
// config sets `OLLAMA_HOST: http://host.docker.internal:11434`).
//
// Resolution order (first non-blank wins):
//   1. an explicit argument (config value the caller already resolved)
//   2. `OLLAMA_ENDPOINT` — the framework's historical name, so existing configs
//      keep their precedence
//   3. `OLLAMA_HOST` — what Ollama itself documents
//   4. `OLLAMA_BASE` — the calibration runner's original name
//   5. `http://localhost:11434`
//
// Rungs 2-4 (and `OLLAMA_API_KEY`) read ONLY the `env` the caller passes, which
// defaults to `process.env`. A caller that injects an env (the CLI's agent-file
// endpoint check) must never be overridden by ambient state: CI's `OLLAMA_HOST`
// once made a matching localhost endpoint look foreign (2026-11-30, c33632d07).

import { OllamaAuthError } from "./errors.js";
import { providerFetch } from "./providers/proxy-fetch.js";

/** Ollama's own default base URL: the last resolution rung. */
export const DEFAULT_OLLAMA_ENDPOINT = "http://localhost:11434";

/** Environment the resolvers read (`process.env` shape). */
export type OllamaEnv = Readonly<Record<string, string | undefined>>;

function firstNonBlank(...values: (string | undefined)[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

/**
 * Resolve the Ollama base URL, normalising the two shapes users actually write.
 *
 * `OLLAMA_HOST=127.0.0.1:11434` (no scheme) is the form Ollama's own docs use
 * for `ollama serve`, so a bare host:port gets `http://` prepended rather than
 * producing an unusable URL. A trailing slash is trimmed so callers can append
 * `/api/show` without doubling it.
 *
 * @param explicit - Caller-resolved value; wins when non-blank.
 * @param env - Environment for the `OLLAMA_ENDPOINT` / `OLLAMA_HOST` / `OLLAMA_BASE`
 *   rungs. Defaults to `process.env`; when given, `process.env` is never read.
 */
export function resolveOllamaEndpoint(explicit?: string, env: OllamaEnv = process.env): string {
  const raw =
    firstNonBlank(explicit, env.OLLAMA_ENDPOINT, env.OLLAMA_HOST, env.OLLAMA_BASE) ??
    DEFAULT_OLLAMA_ENDPOINT;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  return withScheme.replace(/\/+$/, "");
}

/** Where an Ollama call goes and how it authenticates. */
export interface OllamaTarget {
  /** Resolved base URL (no trailing slash). */
  readonly endpoint: string;
  /** Bearer key: explicit value, else `OLLAMA_API_KEY`; absent for local Ollama. */
  readonly apiKey: string | undefined;
  /** Request headers carrying the key. Empty when there is no key. */
  readonly headers: Readonly<Record<string, string>>;
  /** Set when a key was withheld or would travel in cleartext. Never contains a secret. */
  readonly warning?: string;
}

const OLLAMA_CLOUD_ORIGIN = "https://ollama.com";

/** True for 127.0.0.0/8 (loopback) and 0.0.0.0/8 ("this host"; 0.0.0.0 reaches local services). */
function isLocalIPv4(h: string): boolean {
  const m = /^(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.exec(h);
  return m !== null && (m[1] === "127" || Number(m[1]) === 0);
}

/**
 * True when `hostname` (a WHATWG `URL.hostname`, which already folds `127.1`, `0x7f.1` and
 * `0` to dotted IPv4 and compresses IPv6) reaches this machine: `localhost` and `*.localhost`
 * (with or without a trailing dot), IPv4 loopback/unspecified, IPv6 `::1` and `::`, and
 * IPv4-mapped or IPv4-compatible IPv6 forms of those (`::ffff:127.0.0.1` arrives as
 * `::ffff:7f00:1`).
 */
function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (isLocalIPv4(h)) return true;
  if (h === "::1" || h === "::") return true;
  const dotted = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  if (dotted) return isLocalIPv4(dotted[1]!);
  const hex = /^::(?:ffff:)?([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(h);
  if (hex) {
    const firstOctet = parseInt(hex[1]!, 16) >> 8;
    return firstOctet === 127 || firstOctet === 0;
  }
  return false;
}

/**
 * Env/ambient keys may only go to https endpoints (or the Ollama Cloud origin), never loopback.
 * Also gates a stored Ollama key (`resolveProviderKey`), which is sent as an explicit key.
 */
export function ambientKeyAllowed(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (isLoopbackHost(url.hostname)) return false;
  return url.protocol === "https:" || url.origin === OLLAMA_CLOUD_ORIGIN;
}

/**
 * Resolve `{ endpoint, apiKey, headers }` for one Ollama call site.
 *
 * Endpoint: `resolveOllamaEndpoint` (explicit `baseUrl` first, then env).
 * Key: explicit `apiKey` (`.withProvider("ollama", { apiKey })`) is always
 * honoured (caller intent). The ambient key (`ambientApiKey`, else
 * `OLLAMA_API_KEY`) is attached only when the endpoint is https (or exactly
 * `https://ollama.com`) and not loopback; otherwise it is withheld and
 * `warning` says so. Ollama Cloud rejects unauthenticated requests, so every
 * call (pre-flight, /api/show, /api/tags, /api/chat) must use this one
 * result. The key is only ever attached to the resolved endpoint.
 *
 * `env` (default `process.env`) is the only source for the endpoint env rungs
 * and `OLLAMA_API_KEY`; when given, `process.env` is never read.
 */
export function resolveOllamaTarget(
  opts: {
    readonly baseUrl?: string;
    readonly apiKey?: string;
    readonly ambientApiKey?: string;
    readonly env?: OllamaEnv;
  } = {},
): OllamaTarget {
  const env = opts.env ?? process.env;
  const endpoint = resolveOllamaEndpoint(opts.baseUrl, env);
  const explicit = firstNonBlank(opts.apiKey);
  const ambient = firstNonBlank(opts.ambientApiKey, env.OLLAMA_API_KEY);
  let apiKey = explicit;
  let warning: string | undefined;
  if (explicit !== undefined) {
    if (endpoint.startsWith("http://") && !isLoopbackHost(new URL(endpoint).hostname)) {
      warning = `Ollama API key is sent over cleartext http to ${endpoint}. Use https.`;
    }
  } else if (ambient !== undefined) {
    if (ambientKeyAllowed(endpoint)) {
      apiKey = ambient;
    } else if (endpoint.startsWith("http://") && !isLoopbackHost(new URL(endpoint).hostname)) {
      warning = `OLLAMA_API_KEY not sent to cleartext http endpoint ${endpoint}. Use https, or pass apiKey explicitly to .withProvider("ollama", { apiKey }).`;
    }
  }
  return {
    endpoint,
    apiKey,
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    ...(warning !== undefined ? { warning } : {}),
  };
}

/** Outcome of {@link checkOllamaConnection}. `message` never contains the key. */
export type OllamaConnectionCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string; readonly error?: OllamaAuthError };

/**
 * Pre-flight reachability + auth check (`GET {endpoint}/api/tags`, 3s bound).
 * Sends the Bearer key from {@link resolveOllamaTarget}. 401/403 yields a typed
 * {@link OllamaAuthError} (with `status`) alongside the message.
 */
export async function checkOllamaConnection(
  opts: { readonly baseUrl?: string; readonly apiKey?: string } = {},
): Promise<OllamaConnectionCheck> {
  const { endpoint, headers, apiKey } = resolveOllamaTarget(opts);
  try {
    const res = await providerFetch(`${endpoint}/api/tags`, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) return { ok: true };
    if (res.status === 401 || res.status === 403) {
      const error = new OllamaAuthError({
        message: apiKey
          ? `Ollama at ${endpoint} rejected the API key (HTTP ${res.status}).`
          : `Ollama at ${endpoint} requires an API key (HTTP ${res.status}). Set OLLAMA_API_KEY or pass apiKey to .withProvider("ollama", { apiKey }).`,
        status: res.status,
        endpoint,
        keyProvided: apiKey !== undefined,
      });
      return { ok: false, message: error.message, error };
    }
    return { ok: false, message: `Ollama returned HTTP ${res.status}. Is the service running at ${endpoint}?` };
  } catch {
    return {
      ok: false,
      message: `Cannot connect to Ollama at ${endpoint}. Is the Ollama service running?\n  Start it with: ollama serve`,
    };
  }
}

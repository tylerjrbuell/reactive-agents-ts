/**
 * Unified typed `Stimulus` envelope and generic declarative transport schemas
 * for Cortex's connector-agnostic local-first Stimulus Ingress Engine.
 *
 * All 4 generic transport engines (`HttpDeltaPoller`, `OutboundSocketIngress`,
 * `WebhookIngress`, `LocalWatchIngress`) emit this single `Stimulus` envelope
 * into Cortex's Triggers / StimulusPipeline.
 */
import * as crypto from "node:crypto";
import { Schema } from "effect";
import { installedProviderKeyStore } from "../provider-key-store.js";
import { registerRevealedSecrets, scrubSecrets } from "../secret-scrub.js";

/** Transport kinds emitted into the unified Stimulus pipeline. */
export const StimulusTransportSchema = Schema.Literal(
  "mcp_poll",
  "delta_poll",
  "socket",
  "webhook",
  "local_watch",
  "schedule",
  "event",
  "condition",
  "manual",
);
export type StimulusTransport = typeof StimulusTransportSchema.Type;

/** Generic declarative config for `HttpDeltaPoller`. */
export const DeltaPollConfigSchema = Schema.Struct({
  url: Schema.String,
  method: Schema.optional(Schema.Literal("GET", "POST")),
  headers: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.String })),
  authSecretRef: Schema.optional(Schema.String),
  authHeaderName: Schema.optional(Schema.String),
  authScheme: Schema.optional(Schema.String),
  bodyJson: Schema.optional(Schema.String),
  etagHeader: Schema.optional(Schema.String),
  cursorPath: Schema.optional(Schema.String),
  itemsPath: Schema.optional(Schema.String),
  itemIdPath: Schema.optional(Schema.String),
  updatedAtPath: Schema.optional(Schema.String),
  intervalSec: Schema.optional(Schema.Number),
  eventName: Schema.optional(Schema.String),
});
export type DeltaPollConfig = typeof DeltaPollConfigSchema.Type;

/** Generic declarative config for `OutboundSocketIngress` (WSS or SSE). */
export const SocketIngressConfigSchema = Schema.Struct({
  connectUrl: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.Literal("ws", "sse")),
  handshakeUrl: Schema.optional(Schema.String),
  handshakeMethod: Schema.optional(Schema.Literal("GET", "POST")),
  handshakeUrlPath: Schema.optional(Schema.String),
  authSecretRef: Schema.optional(Schema.String),
  authHeaderName: Schema.optional(Schema.String),
  authScheme: Schema.optional(Schema.String),
  ackTemplate: Schema.optional(Schema.String),
  eventPath: Schema.optional(Schema.String),
  eventTypePath: Schema.optional(Schema.String),
  reconnectBaseMs: Schema.optional(Schema.Number),
  reconnectMaxMs: Schema.optional(Schema.Number),
  eventName: Schema.optional(Schema.String),
});
export type SocketIngressConfig = typeof SocketIngressConfigSchema.Type;

/** Generic declarative config for `WebhookIngress` (`POST /api/triggers/webhook/:id`). */
export const WebhookIngressConfigSchema = Schema.Struct({
  signatureHeader: Schema.optional(Schema.String),
  hmacAlgorithm: Schema.optional(Schema.Literal("sha256", "sha1", "sha512")),
  signaturePrefix: Schema.optional(Schema.String),
  secretRef: Schema.optional(Schema.String),
  /**
   * Cortex-only explicit opt-in: accept POSTs with no signature (no `secretRef`). Without a
   * `secretRef` and without this flag the ingress answers 401. Never set by default.
   */
  allowUnsigned: Schema.optional(Schema.Boolean),
  challengeField: Schema.optional(Schema.String),
  eventTypeHeader: Schema.optional(Schema.String),
  eventTypePath: Schema.optional(Schema.String),
  eventName: Schema.optional(Schema.String),
  /**
   * When true, legacy body-only signatures are rejected (`timestamp-required`):
   * the sender must sign `${timestamp}.${rawBody}` and send `x-cortex-timestamp`.
   * Absent/false keeps body-only senders working (they are still replay-deduped).
   */
  requireTimestamp: Schema.optional(Schema.Boolean),
});
export type WebhookIngressConfig = typeof WebhookIngressConfigSchema.Type;

/** Generic declarative config for `LocalWatchIngress`. */
export const LocalWatchConfigSchema = Schema.Struct({
  paths: Schema.Array(Schema.String),
  glob: Schema.optional(Schema.String),
  debounceMs: Schema.optional(Schema.Number),
  eventName: Schema.optional(Schema.String),
});
export type LocalWatchConfig = typeof LocalWatchConfigSchema.Type;

/** Generic declarative config for `McpToolDeltaPoller` (5th stimulus ingress transport). */
export const McpPollConfigSchema = Schema.Struct({
  serverId: Schema.String,
  serverName: Schema.optional(Schema.String),
  toolName: Schema.String,
  toolArgs: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.Unknown })),
  resourceId: Schema.optional(Schema.String),
  resourceLabel: Schema.optional(Schema.String),
  resourceKind: Schema.optional(Schema.String),
  watchMode: Schema.optional(Schema.String),
  itemsPath: Schema.optional(Schema.String),
  itemIdPath: Schema.optional(Schema.String),
  updatedAtPath: Schema.optional(Schema.String),
  intervalSec: Schema.optional(Schema.Number),
  eventName: Schema.optional(Schema.String),
  coalesceWindowMs: Schema.optional(Schema.Number),
  coalesceMaxBatchSize: Schema.optional(Schema.Number),
  maxConsecutiveFailures: Schema.optional(Schema.Number),
  maxRunsPerHour: Schema.optional(Schema.Number),
});
export type McpPollConfig = typeof McpPollConfigSchema.Type;

/** Unified Stimulus envelope emitted by all generic transport engines. */
export interface Stimulus {
  readonly id: string;
  readonly triggerId: string;
  readonly autonomicId: string;
  readonly transport: StimulusTransport;
  readonly eventName: string;
  readonly itemId?: string;
  /** Optional already-recorded firing ID (e.g. from synchronous webhook response) to avoid duplicate rows. */
  readonly existingFiringId?: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly receivedAt: number;
  readonly tokensUsed: 0;
}

/** Injectable secret resolver mapping a `secretRef` key name to its secret value. */
export type SecretResolver = (secretRef: string) => string | undefined;

/** Injectable HTTP fetch function for deterministic testing. */
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

const SENSITIVE_HEADER_RE = /^(authorization|proxy-authorization|x-api-key|api-key|x-auth-token|x-webhook-secret|cookie)$/i;

/** Mint a unique Stimulus id. */
export function mintStimulusId(prefix = "stim"): string {
  return `${prefix}-${crypto.randomBytes(6).toString("hex")}`;
}

/** Optional CLI token resolver for `cli:<tool>` secret references (e.g. `cli:gh`). */
export type CliTokenResolver = (tool: string) => string | undefined;

/**
 * Default secret resolver: checks installed Cortex `ProviderKeyStore` under
 * `trigger:<ref>` then `<ref>`, then an explicitly provided `env` map, and
 * finally an optional `cliTokenResolver` for `cli:<tool>` references.
 * Registers any resolved value with `secret-scrub.ts` so it can never leak.
 */
export function makeDefaultSecretResolver(
  env: Readonly<Record<string, string | undefined>> = {},
  opts: { readonly cliTokenResolver?: CliTokenResolver } = {},
): SecretResolver {
  return (secretRef: string): string | undefined => {
    const key = secretRef.trim();
    if (!key) return undefined;
    const store = installedProviderKeyStore();
    const fromStore = store?.getSecret(`trigger:${key}`) ?? store?.getSecret(key);
    let val = fromStore ?? env[key];
    if (!val && key.startsWith("cli:") && opts.cliTokenResolver) {
      const tool = key.slice("cli:".length).trim();
      if (tool) {
        val = opts.cliTokenResolver(tool);
      }
    }
    if (val && val.length > 0) {
      registerRevealedSecrets([val]);
      return val;
    }
    return undefined;
  };
}

/** Strip sensitive header values so raw credentials are never persisted or echoed back. */
export function sanitizeHeadersForStorage(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_RE.test(k.trim())) {
      // Never store raw auth credentials in static headers; use authSecretRef instead.
      continue;
    }
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Scrub any registered revealed secrets from an API or Chat tool response object. */
export function scrubStimulusOutput<T>(value: T): T {
  return scrubSecrets(value);
}

/** Render simple `{{path}}` placeholders against a plain JSON object. */
export function renderSimpleTemplate(
  template: string,
  data: Readonly<Record<string, unknown>>,
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, pathStr: string) => {
    const parts = pathStr.split(".").filter(Boolean);
    let cur: unknown = data;
    for (const part of parts) {
      if (cur === null || cur === undefined || typeof cur !== "object") return match;
      cur = (cur as Record<string, unknown>)[part];
    }
    if (cur === undefined || cur === null) return match;
    return typeof cur === "string" || typeof cur === "number" || typeof cur === "boolean"
      ? String(cur)
      : JSON.stringify(cur);
  });
}

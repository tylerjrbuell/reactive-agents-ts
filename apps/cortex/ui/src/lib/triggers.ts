/**
 * Client-side types, pure helpers, Event Catalog, prompt preview, and HTTP
 * client for the Cortex Triggers & Event Rules Engine (`/api/triggers`).
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import { describeCron } from "./autonomics.js";
import type { InboxBadgeTone } from "./bot-inbox.js";
import type { IconName } from "./icons.js";
import type { McpPollConfig } from "./connector-triggers.js";
export type { McpPollConfig } from "./connector-triggers.js";

export type TriggerKind =
  | "mcp_poll"
  | "schedule"
  | "event"
  | "webhook"
  | "delta_poll"
  | "socket"
  | "local_watch"
  | "condition"
  | "manual";

export type TriggerPresetId =
  | "notion-delta-poll"
  | "notion-webhook"
  | "github-etag-poll"
  | "github-pr-poll"
  | "github-ci-failure"
  | "linear-delta-poll"
  | "rss-changelog-poll"
  | "slack-socket"
  | "local-fs-watch";

export interface DeltaPollConfig {
  readonly url: string;
  readonly method?: "GET" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly authSecretRef?: string;
  readonly authHeaderName?: string;
  readonly authScheme?: string;
  readonly bodyJson?: string;
  readonly etagHeader?: string;
  readonly cursorPath?: string;
  readonly itemsPath?: string;
  readonly itemIdPath?: string;
  readonly updatedAtPath?: string;
  readonly intervalSec?: number;
  readonly eventName?: string;
}

export interface SocketIngressConfig {
  readonly connectUrl?: string;
  readonly mode?: "ws" | "sse";
  readonly handshakeUrl?: string;
  readonly handshakeMethod?: "GET" | "POST";
  readonly handshakeUrlPath?: string;
  readonly authSecretRef?: string;
  readonly authHeaderName?: string;
  readonly authScheme?: string;
  readonly ackTemplate?: string;
  readonly eventPath?: string;
  readonly eventTypePath?: string;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly eventName?: string;
}

export interface WebhookIngressConfig {
  readonly signatureHeader?: string;
  readonly hmacAlgorithm?: "sha256" | "sha1" | "sha512";
  readonly signaturePrefix?: string;
  readonly secretRef?: string;
  /** Explicit opt-in to accept requests with no signature. Never on by default. */
  readonly allowUnsigned?: boolean;
  readonly challengeField?: string;
  readonly eventTypeHeader?: string;
  readonly eventTypePath?: string;
  readonly eventName?: string;
  /** Reject body-only signatures; sender must send `x-cortex-timestamp` and sign `${timestamp}.${body}`. */
  readonly requireTimestamp?: boolean;
}

export type CorrelationMode = "all" | "sequence";

export interface TriggerCorrelationConfig {
  readonly mode: CorrelationMode;
  readonly events: readonly string[];
  readonly windowSeconds: number;
  readonly joinKeyPath?: string;
}

export interface TriggerEmitConfig {
  readonly eventName: string;
  readonly payloadMap?: Readonly<Record<string, string>>;
  readonly stopAfterEmit?: boolean;
}

export interface LocalWatchConfig {
  readonly paths: readonly string[];
  readonly glob?: string;
  readonly debounceMs?: number;
  readonly eventName?: string;
}

export interface TriggerPresetDefinition {
  readonly id: TriggerPresetId;
  readonly label: string;
  readonly transportLabel: string;
  readonly kind: "delta_poll" | "webhook" | "socket" | "local_watch";
  readonly description: string;
  readonly defaultName: string;
  readonly defaultPromptTemplate: string;
  readonly defaultMatchers?: TriggerMatcherGroup;
  readonly defaultFlowControl?: TriggerFlowControl;
  readonly config: TriggerConfig;
}

export interface PollTriggerResult {
  readonly ok: boolean;
  readonly transport: string;
  readonly status?: number;
  readonly notModified: boolean;
  readonly matchedCount: number;
  readonly cursor?: string | null;
  readonly etag?: string | null;
  readonly outcome?: TriggerOutcome;
  readonly reason?: string;
  readonly error?: string;
  readonly tokensUsed: 0;
}

export interface RunTriggerResult {
  readonly ok: boolean;
  readonly firingId: string;
  readonly outcome: TriggerOutcome;
  readonly fired: boolean;
  readonly reason: string;
  readonly runId: string | null;
  readonly simulated: 0;
}

export type MatcherOperator =
  | "eq"
  | "neq"
  | "contains"
  | "matches"
  | "glob"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "exists";

export type MatcherLogic = "and" | "or" | "all" | "any" | "not";

export type ConditionMetric =
  | "failure_rate"
  | "spend_usd"
  | "stale_wait_minutes"
  | "consecutive_failures";

export type TriggerOutcome =
  | "matched"
  | "suppressed"
  | "cooldown"
  | "deduped"
  | "rate_limited"
  | "quiet_hours"
  | "disabled";

export interface TriggerMatcherCondition {
  readonly field: string;
  readonly op: MatcherOperator;
  readonly value?: unknown;
}

export interface TriggerMatcherGroup {
  readonly logic: MatcherLogic;
  readonly conditions: readonly TriggerMatcherCondition[];
  readonly groups?: readonly TriggerMatcherGroup[];
}

export type ReflexRunContext = "new-thread" | "home-chat" | "reuse-thread";

export interface ReflexModelOverride {
  readonly provider?: string;
  readonly model?: string;
}

export type ReflexDeliveryTarget = "home-chat" | "inbox" | "silent-unless-alert";

export interface ReflexDeliveryConfig {
  readonly target: ReflexDeliveryTarget;
  readonly letAutonomicReact: boolean;
  readonly targetBotId?: string;
  readonly channelId?: string;
}

export interface TriggerFlowControl {
  readonly cooldownSeconds?: number;
  readonly dedupeKeyTemplate?: string;
  readonly debounceSeconds?: number;
  readonly rateLimitPerHour?: number;
  readonly precheckEnabled?: boolean;
  readonly precheckCommand?: string;
  readonly precheckTimeoutMs?: number;
  readonly precheckCwd?: string;
  readonly precheckWakeOnTimeout?: boolean;
  readonly coalesceWindowMs?: number;
  readonly maxConsecutiveFailures?: number;
}

export interface TriggerCatchUpConfig {
  readonly mode?: "skip" | "fire-once" | "fire-all";
  readonly graceMs?: number;
  readonly maxFires?: number;
}

export interface TriggerConfig {
  readonly presetId?: string;
  readonly cron?: string;
  readonly intervalSeconds?: number;
  readonly timezone?: string;
  readonly catchUp?: TriggerCatchUpConfig;
  readonly quietHoursStart?: string;
  readonly quietHoursEnd?: string;
  readonly eventName?: string;
  readonly ruleId?: string;
  readonly webhookPath?: string;
  readonly webhookSecretHint?: string;
  readonly webhookSigningHeader?: string;
  readonly webhook?: WebhookIngressConfig;
  readonly deltaPoll?: DeltaPollConfig;
  readonly mcpPoll?: McpPollConfig;
  readonly socket?: SocketIngressConfig;
  readonly localWatch?: LocalWatchConfig;
  readonly conditionMetric?: ConditionMetric;
  readonly conditionThreshold?: number;
  readonly conditionWindowMinutes?: number;
  readonly correlate?: TriggerCorrelationConfig;
  readonly emit?: TriggerEmitConfig;
  readonly runContext?: ReflexRunContext;
  readonly modelOverride?: ReflexModelOverride | null;
  readonly effortOverride?: "low" | "medium" | "high" | "max";
  readonly workspaceOverride?: string;
  readonly delivery?: ReflexDeliveryConfig;
}

export interface TriggerRecord {
  readonly id: string;
  readonly autonomicId: string;
  readonly name: string;
  readonly kind: TriggerKind;
  readonly enabled: boolean;
  readonly config: TriggerConfig;
  readonly matchers: TriggerMatcherGroup;
  readonly flowControl: TriggerFlowControl;
  readonly promptTemplate: string;
  readonly firedCount: number;
  readonly suppressedCount: number;
  readonly lastFiredAt: number | null;
  readonly lastOutcome: TriggerOutcome | null;
  readonly nextRunAt?: number | null;
  readonly lastVerdict?: TriggerOutcome | null;
  readonly lastCostUsd?: number | null;
  readonly totalTokensUsed?: number;
  readonly totalCostUsd?: number;
  readonly spend24hUsd?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TriggerFiringRecord {
  readonly id: string;
  readonly triggerId: string;
  readonly autonomicId: string;
  readonly triggerName?: string;
  readonly outcome: TriggerOutcome;
  readonly reason: string;
  readonly eventName: string | null;
  readonly dedupeKey: string | null;
  readonly renderedPrompt: string | null;
  readonly runId: string | null;
  readonly runStatus?: string | null;
  readonly durationMs?: number | null;
  readonly tokensUsed?: number | null;
  readonly costUsd?: number | null;
  readonly errorMessage?: string | null;
  readonly simulated: boolean;
  readonly createdAt: number;
}

export interface SimulateTriggerResult {
  readonly matched: boolean;
  readonly outcome: TriggerOutcome;
  readonly reason: string;
  readonly failedConditions: readonly string[];
  readonly renderedPrompt: string;
  readonly unresolvedVariables: readonly string[];
  readonly dedupeKey: string | null;
  readonly tokensUsed: 0;
  readonly readOnly: true;
  readonly recordedSummary?: {
    readonly eventCount: number;
    readonly wouldFire: number;
    readonly suppressed: number;
  };
}

export interface EventCatalogItem {
  readonly name: string;
  readonly category: "github" | "linear" | "runs" | "gates" | "cortex";
  readonly description: string;
  readonly samplePayload: Readonly<Record<string, unknown>>;
}

export interface TriggerUpsertPayload {
  readonly id?: string;
  readonly autonomicId: string;
  readonly name: string;
  readonly kind: TriggerKind;
  readonly enabled?: boolean;
  readonly config?: TriggerConfig;
  readonly matchers?: TriggerMatcherGroup;
  readonly flowControl?: TriggerFlowControl;
  readonly promptTemplate?: string;
}

export type TriggerApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly code?: string };

export const TRIGGER_KIND_META: readonly {
  readonly kind: TriggerKind;
  readonly label: string;
  readonly hint: string;
  readonly icon: IconName;
}[] = [
  { kind: "mcp_poll", label: "Connector", hint: "0-token MCP watch", icon: "server" },
  { kind: "delta_poll", label: "Delta Poll", hint: "0-token REST/GraphQL", icon: "retry" },
  { kind: "socket", label: "Socket", hint: "Outbound WSS / SSE", icon: "beacon" },
  { kind: "webhook", label: "Webhook", hint: "Signed HTTP ingress", icon: "external" },
  { kind: "local_watch", label: "Local Watch", hint: "Debounced FS watch", icon: "folder" },
  { kind: "schedule", label: "Schedule", hint: "Cron & quiet hours", icon: "clock" },
  { kind: "event", label: "Event", hint: "Catalog & wildcards", icon: "bolt" },
  { kind: "condition", label: "Condition", hint: "Metric threshold", icon: "signal" },
  { kind: "manual", label: "Manual", hint: "Run on demand", icon: "play" },
];

export { DEFAULT_TRIGGER_PRESETS } from "./trigger-presets.js";

export const MATCHER_OPERATOR_OPTIONS: readonly { readonly value: MatcherOperator; readonly label: string }[] = [
  { value: "eq", label: "equals" },
  { value: "neq", label: "not equals" },
  { value: "contains", label: "contains" },
  { value: "matches", label: "matches regex" },
  { value: "glob", label: "matches glob" },
  { value: "gt", label: "greater than" },
  { value: "gte", label: "at least (>=)" },
  { value: "lt", label: "less than" },
  { value: "lte", label: "at most (<=)" },
  { value: "in", label: "in list" },
  { value: "exists", label: "exists" },
];

export const CONDITION_METRIC_OPTIONS: readonly { readonly value: ConditionMetric; readonly label: string }[] = [
  { value: "failure_rate", label: "Failure rate (%)" },
  { value: "spend_usd", label: "Spend threshold ($)" },
  { value: "stale_wait_minutes", label: "Stale wait (min)" },
  { value: "consecutive_failures", label: "Consecutive failures" },
];

export const PROMPT_VARIABLE_CHIPS: readonly { readonly token: string; readonly label: string }[] = [
  { token: "{{event.name}}", label: "event.name" },
  { token: "{{event.payload.}}", label: "event.payload.*" },
  { token: "{{trigger.name}}", label: "trigger.name" },
  { token: "{{now}}", label: "now" },
];

export const DEFAULT_EVENT_CATALOG: readonly EventCatalogItem[] = [
  {
    name: "github.pr.opened",
    category: "github",
    description: "Pull request opened or marked ready for review",
    samplePayload: { action: "opened", pull_request: { number: 464, title: "Add Triggers Engine", draft: false, base: { ref: "dev" } } },
  },
  {
    name: "github.ci.failed",
    category: "github",
    description: "CI workflow or check suite finished with failure",
    samplePayload: { workflow: "ci", conclusion: "failure", sha: "e2307c62b", branch: "dev" },
  },
  {
    name: "linear.issue.created",
    category: "linear",
    description: "New Linear issue created in a tracked team",
    samplePayload: { id: "LIN-159", title: "Triggers engine", priority: 1, labels: ["cortex", "p1"] },
  },
  {
    name: "run.failed",
    category: "runs",
    description: "An agent run terminated with an error or abstention",
    samplePayload: { runId: "run-901", agentId: "pr-bot", error: "tool timeout", consecutive_failures: 3 },
  },
  {
    name: "run.completed",
    category: "runs",
    description: "An agent run completed successfully",
    samplePayload: { runId: "run-902", agentId: "crypto-bot", cost_usd: 0.04, tokens: 1840 },
  },
  {
    name: "gate.waiting",
    category: "gates",
    description: "A DecisionGate or approval pause is waiting for a human",
    samplePayload: { gateId: "gate-12", workItemId: "wi-7", kind: "approval", stale_wait_minutes: 45 },
  },
  {
    name: "cortex.resource.changed",
    category: "cortex",
    description: "A Cortex desk resource (autonomics, settings, mcp, evals) mutated",
    samplePayload: { resource: "autonomics", action: "update", id: "crypto-bot" },
  },
];

export function triggerKindIcon(kind: TriggerKind): IconName {
  return TRIGGER_KIND_META.find((m) => m.kind === kind)?.icon ?? "bolt";
}

export function triggerKindLabel(kind: TriggerKind): string {
  return TRIGGER_KIND_META.find((m) => m.kind === kind)?.label ?? kind;
}

export function triggerOutcomeTone(outcome: TriggerOutcome): InboxBadgeTone {
  if (outcome === "matched") return "ok";
  if (outcome === "disabled") return "neutral";
  return "warn";
}

export function triggerOutcomeLabel(outcome: TriggerOutcome): string {
  switch (outcome) {
    case "matched": return "Matched";
    case "suppressed": return "Suppressed";
    case "cooldown": return "Cooldown";
    case "deduped": return "Deduped";
    case "rate_limited": return "Rate limited";
    case "quiet_hours": return "Quiet hours";
    case "disabled": return "Paused";
  }
}

/** Concise one-line spec badge text for a trigger row. */
export function formatTriggerSpec(trigger: Pick<TriggerRecord, "kind" | "config">): string {
  switch (trigger.kind) {
    case "mcp_poll": {
      const m = trigger.config.mcpPoll;
      const target = m?.resourceLabel || m?.toolName || m?.serverName || "MCP connector";
      const sec = m?.intervalSec ?? 60;
      return `${target} · ${sec}s`;
    }
    case "delta_poll": {
      const url = trigger.config.deltaPoll?.url || "https://…";
      const sec = trigger.config.deltaPoll?.intervalSec ?? 60;
      return `${url} · ${sec}s`;
    }
    case "socket":
      return trigger.config.socket?.connectUrl || trigger.config.socket?.handshakeUrl || "wss://…";
    case "local_watch": {
      const p = trigger.config.localWatch?.paths?.[0] || ".";
      const g = trigger.config.localWatch?.glob;
      return g ? `${p} (${g})` : p;
    }
    case "schedule":
      if (trigger.config.cron) return describeCron(trigger.config.cron);
      if (trigger.config.intervalSeconds) return `Every ${trigger.config.intervalSeconds}s`;
      return "Schedule";
    case "event":
      return trigger.config.eventName || "Any event";
    case "webhook":
      return trigger.config.webhookPath || "/api/triggers/webhook/…";
    case "condition":
      return `${trigger.config.conditionMetric ?? "metric"} >= ${trigger.config.conditionThreshold ?? 0}`;
    case "manual":
      return "On demand";
  }
}

/** Filter the Event Catalog by name, category, or description. */
export function filterEventCatalog(
  catalog: readonly EventCatalogItem[],
  query: string,
): readonly EventCatalogItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return catalog;
  return catalog.filter(
    (item) =>
      item.name.toLowerCase().includes(q) ||
      item.category.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q),
  );
}

/** Live client-side prompt template preview matching the server interpolator. */
export function previewPromptTemplate(
  template: string,
  ctx: {
    readonly eventName: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly triggerName: string;
    readonly nowIso?: string;
  },
): string {
  if (!template) return "";
  const nowIso = ctx.nowIso ?? new Date().toISOString();
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, token: string) => {
    if (token === "now") return nowIso;
    if (token === "event.name") return ctx.eventName || "event";
    if (token === "trigger.name") return ctx.triggerName || "trigger";
    if (token.startsWith("event.payload.") || (token.startsWith("event.") && token !== "event.name")) {
      const subPath = token.startsWith("event.payload.")
        ? token.slice("event.payload.".length)
        : token.slice("event.".length);
      const parts = subPath.split(".").filter(Boolean);
      let cur: unknown = ctx.payload;
      for (const part of parts) {
        if (cur === null || cur === undefined || typeof cur !== "object") return match;
        cur = (cur as Record<string, unknown>)[part];
      }
      if (cur === undefined) return match;
      return typeof cur === "string" || typeof cur === "number" || typeof cur === "boolean"
        ? String(cur)
        : JSON.stringify(cur);
    }
    return match;
  });
}

// ─── HTTP Client ───

type ApiFetcher = (input: string, init?: RequestInit) => Promise<Response>;

async function parseError(res: Response): Promise<{ error: string; code?: string }> {
  try {
    const body = (await res.json()) as { error?: unknown; code?: unknown };
    const error = typeof body.error === "string" && body.error.trim() ? body.error : `Request failed (${res.status})`;
    return typeof body.code === "string" ? { error, code: body.code } : { error };
  } catch {
    return { error: `Request failed (${res.status})` };
  }
}

export async function fetchTriggersApi(
  autonomicId?: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<
  TriggerApiResult<{
    triggers: readonly TriggerRecord[];
    catalog: readonly EventCatalogItem[];
    presets?: readonly TriggerPresetDefinition[];
  }>
> {
  try {
    const qs = autonomicId ? `?autonomicId=${encodeURIComponent(autonomicId)}` : "";
    const res = await fetcher(`${baseUrl}/api/triggers${qs}`, { method: "GET" });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as {
      triggers: readonly TriggerRecord[];
      catalog: readonly EventCatalogItem[];
      presets?: readonly TriggerPresetDefinition[];
    };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function pollTriggerApi(
  id: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<PollTriggerResult>> {
  try {
    const res = await fetcher(`${baseUrl}/api/triggers/${encodeURIComponent(id)}/poll`, {
      method: "POST",
    });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as PollTriggerResult;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function runTriggerApi(
  id: string,
  payload?: Readonly<Record<string, unknown>>,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<RunTriggerResult>> {
  try {
    const res = await fetcher(`${baseUrl}/api/reflexes/${encodeURIComponent(id)}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload ? { payload } : {}),
    });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as RunTriggerResult;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function fetchTriggerFiringsApi(
  filter: { readonly autonomicId?: string; readonly triggerId?: string; readonly limit?: number } = {},
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<{ firings: readonly TriggerFiringRecord[] }>> {
  try {
    const sp = new URLSearchParams();
    if (filter.autonomicId) sp.set("autonomicId", filter.autonomicId);
    if (filter.triggerId) sp.set("triggerId", filter.triggerId);
    if (filter.limit !== undefined) sp.set("limit", String(filter.limit));
    const qs = sp.toString() ? `?${sp.toString()}` : "";
    const res = await fetcher(`${baseUrl}/api/triggers/firings${qs}`, { method: "GET" });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as { firings: readonly TriggerFiringRecord[] };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

/**
 * A create/update/rotate response. `signingSecret` is present only on the call that generated a
 * webhook secret: show it once, keep it in memory only.
 */
export interface TriggerMutationData {
  readonly trigger: TriggerRecord;
  readonly signingSecret?: string;
}

export async function createTriggerApi(
  payload: TriggerUpsertPayload,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<TriggerMutationData>> {
  try {
    const res = await fetcher(`${baseUrl}/api/triggers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as TriggerMutationData;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function updateTriggerApi(
  id: string,
  payload: Partial<TriggerUpsertPayload>,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<TriggerMutationData>> {
  try {
    const res = await fetcher(`${baseUrl}/api/triggers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as TriggerMutationData;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

/** Replace a webhook Reflex's signing secret; the new plaintext comes back once in `signingSecret`. */
export async function rotateWebhookSecretApi(
  id: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<TriggerMutationData>> {
  try {
    const res = await fetcher(`${baseUrl}/api/triggers/${encodeURIComponent(id)}/webhook-secret`, { method: "POST" });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as TriggerMutationData;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function toggleTriggerApi(
  id: string,
  enabled: boolean,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<{ trigger: TriggerRecord }>> {
  try {
    const res = await fetcher(`${baseUrl}/api/triggers/${encodeURIComponent(id)}/toggle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as { trigger: TriggerRecord };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function deleteTriggerApi(
  id: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<{ deleted: boolean; id: string; autonomicId: string }>> {
  try {
    const res = await fetcher(`${baseUrl}/api/triggers/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as { deleted: boolean; id: string; autonomicId: string };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function simulateTriggerApi(
  body: {
    readonly triggerId?: string;
    readonly draft?: TriggerUpsertPayload;
    readonly sampleEvent?: { readonly name?: string; readonly payload?: Readonly<Record<string, unknown>> };
    readonly includeRecorded?: boolean;
  },
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<SimulateTriggerResult>> {
  try {
    const res = await fetcher(`${baseUrl}/api/triggers/simulate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as SimulateTriggerResult;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

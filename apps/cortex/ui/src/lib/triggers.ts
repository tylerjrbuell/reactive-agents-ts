/**
 * Client-side types, pure helpers, Event Catalog, prompt preview, and HTTP
 * client for the Cortex Triggers & Event Rules Engine (`/api/triggers`).
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import { describeCron } from "./autonomics.js";
import type { InboxBadgeTone } from "./bot-inbox.js";
import type { IconName } from "./icons.js";

export type TriggerKind = "schedule" | "event" | "webhook" | "condition" | "manual";

export type MatcherOperator =
  | "eq"
  | "neq"
  | "contains"
  | "matches"
  | "gt"
  | "lt"
  | "in"
  | "exists";

export type MatcherLogic = "and" | "or";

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
}

export interface TriggerFlowControl {
  readonly cooldownSeconds?: number;
  readonly dedupeKeyTemplate?: string;
  readonly debounceSeconds?: number;
  readonly rateLimitPerHour?: number;
}

export interface TriggerConfig {
  readonly cron?: string;
  readonly intervalSeconds?: number;
  readonly timezone?: string;
  readonly quietHoursStart?: string;
  readonly quietHoursEnd?: string;
  readonly eventName?: string;
  readonly ruleId?: string;
  readonly webhookPath?: string;
  readonly webhookSecretHint?: string;
  readonly webhookSigningHeader?: string;
  readonly conditionMetric?: ConditionMetric;
  readonly conditionThreshold?: number;
  readonly conditionWindowMinutes?: number;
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
  { kind: "schedule", label: "Schedule", hint: "Cron & quiet hours", icon: "clock" },
  { kind: "event", label: "Event", hint: "Catalog & wildcards", icon: "bolt" },
  { kind: "webhook", label: "Webhook", hint: "Signed HTTP path", icon: "external" },
  { kind: "condition", label: "Condition", hint: "Metric threshold", icon: "signal" },
  { kind: "manual", label: "Manual", hint: "Run on demand", icon: "play" },
];

export const MATCHER_OPERATOR_OPTIONS: readonly { readonly value: MatcherOperator; readonly label: string }[] = [
  { value: "eq", label: "equals" },
  { value: "neq", label: "not equals" },
  { value: "contains", label: "contains" },
  { value: "matches", label: "matches regex" },
  { value: "gt", label: "greater than" },
  { value: "lt", label: "less than" },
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
    case "schedule":
      if (trigger.config.cron) return describeCron(trigger.config.cron);
      if (trigger.config.intervalSeconds) return `Every ${trigger.config.intervalSeconds}s`;
      return "Schedule";
    case "event":
      return trigger.config.eventName || "Any event";
    case "webhook":
      return trigger.config.webhookPath || "/api/webhooks/triggers/…";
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
): Promise<TriggerApiResult<{ triggers: readonly TriggerRecord[]; catalog: readonly EventCatalogItem[] }>> {
  try {
    const qs = autonomicId ? `?autonomicId=${encodeURIComponent(autonomicId)}` : "";
    const res = await fetcher(`${baseUrl}/api/triggers${qs}`, { method: "GET" });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as { triggers: readonly TriggerRecord[]; catalog: readonly EventCatalogItem[] };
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

export async function createTriggerApi(
  payload: TriggerUpsertPayload,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<{ trigger: TriggerRecord }>> {
  try {
    const res = await fetcher(`${baseUrl}/api/triggers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as { trigger: TriggerRecord };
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
): Promise<TriggerApiResult<{ trigger: TriggerRecord }>> {
  try {
    const res = await fetcher(`${baseUrl}/api/triggers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return { ok: false, status: res.status, ...(await parseError(res)) };
    const data = (await res.json()) as { trigger: TriggerRecord };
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

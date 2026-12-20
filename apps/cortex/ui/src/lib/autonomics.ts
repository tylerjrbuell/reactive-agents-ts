/**
 * Pure helpers, policy posture presets, and HTTP client for the Cortex
 * Autonomics (`/autonomics`) create & manage flow.
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import type { InboxBadgeTone } from "./bot-inbox.js";

/** Supported trigger modes for an Autonomic. */
export type AutonomicTriggerMode = "manual" | "schedule" | "event";

/** Supported simplified policy postures mapped to `BotHomeManifest.autonomy`. */
export type AutonomicPosture = "read-only" | "scoped" | "approval-required";

/** Trigger config stored alongside the `BotHomeManifest`. */
export interface AutonomicTriggerConfig {
  readonly mode: AutonomicTriggerMode;
  readonly schedule?: string;
  readonly event?: string;
  readonly ruleId?: string;
  readonly dedupeTtlMs?: number;
  readonly debounceMs?: number;
}

/** Tool rules shape matching `@reactive-agents/runtime` `BotHomeAutonomy`. */
export interface AutonomicAutonomyConfig {
  readonly defaultAction?: "allow" | "deny";
  readonly tools?: {
    readonly allow?: readonly string[];
    readonly deny?: readonly string[];
    readonly requireApproval?: readonly string[];
  };
  readonly wake?: {
    readonly enabled?: boolean;
    readonly mode?: "event-driven" | "scheduled" | "hybrid";
  };
}

/** Policy summary returned by `GET /api/autonomics`. */
export interface AutonomicPolicySummary {
  readonly defaultAction: "allow" | "deny";
  readonly toolRuleCount: number;
  readonly allowedTools: readonly string[];
  readonly deniedTools: readonly string[];
  readonly requireApprovalTools: readonly string[];
  readonly wakeMode?: "event-driven" | "scheduled" | "hybrid";
}

/** Live `runs.db` rollup returned on each Autonomic entry. */
export interface AutonomicRunSummary {
  readonly workItemCount: number;
  readonly pendingGateCount: number;
  readonly pendingWaitCount: number;
  readonly activeCount: number;
  readonly needsYouCount: number;
  readonly lastStimulusAt: number | null;
  readonly lastStimulusOutcome: string | null;
  readonly lastUpdatedAt: number | null;
}

/** Unified Autonomic record returned by `/api/autonomics`. */
export interface AutonomicEntry {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly configured: boolean;
  readonly status: "active" | "paused" | "external";
  readonly manifest: Readonly<Record<string, unknown>> | null;
  readonly policySummary: AutonomicPolicySummary | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly systemPrompt: string | null;
  readonly prompt: string | null;
  readonly trigger: AutonomicTriggerConfig | null;
  readonly schedule: string | null;
  readonly processRunning: boolean;
  readonly lastFiredAt: number | null;
  readonly lastRunAt: number | null;
  readonly runCount: number;
  readonly createdAt: number | null;
  readonly updatedAt: number | null;
  readonly summary: AutonomicRunSummary;
}

/** Payload sent to `POST /api/autonomics` or `PATCH /api/autonomics/:id`. */
export interface AutonomicMutationPayload {
  readonly id?: string;
  readonly name?: string;
  readonly description?: string;
  readonly systemPrompt?: string;
  readonly prompt?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly enabled?: boolean;
  readonly autonomy?: AutonomicAutonomyConfig;
  readonly trigger?: AutonomicTriggerConfig;
}

/** Result of `POST /api/bot-inbox/triggers/simulate`. */
export interface TriggerSimulationResponse {
  readonly ruleId?: string;
  readonly eventCount: number;
  readonly ledgerCount: number;
  readonly simulation: {
    readonly totalEvents: number;
    readonly firedCount: number;
    readonly suppressedCount: number;
    readonly samples?: ReadonlyArray<{
      readonly evaluationId?: string;
      readonly ruleId?: string;
      readonly outcome?: string;
      readonly reason?: string;
    }>;
  };
  readonly readOnly: true;
}

export type AutonomicApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly code?: string };

export const AUTONOMIC_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const POSTURE_OPTIONS = [
  {
    value: "read-only",
    label: "Read-only",
    description: "Deny by default; allow inspection tools only",
  },
  {
    value: "scoped",
    label: "Scoped tools",
    description: "Allow read and search tools; ask before writes",
  },
  {
    value: "approval-required",
    label: "Approval required",
    description: "Require human approval for write, edit, and shell tools",
  },
] as const;

export const TRIGGER_MODE_OPTIONS = [
  {
    value: "manual",
    label: "Manual",
    description: "Run on demand from Cortex or CLI",
  },
  {
    value: "schedule",
    label: "Schedule (cron)",
    description: "Run on a 5-field cron expression",
  },
  {
    value: "event",
    label: "Event rule",
    description: "React to StimulusPipeline events",
  },
] as const;

const READ_ONLY_TOOLS = ["file-read", "web-search", "http-get"] as const;
const SCOPED_APPROVAL_TOOLS = ["file-write", "file-edit"] as const;
const STRICT_APPROVAL_TOOLS = ["file-write", "file-edit", "shell-execute", "code-execute"] as const;

/** Auto-slugify a human-readable name into a valid Autonomic ID. */
export function slugifyAutonomicId(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_]+$/, "")
    .slice(0, 64);
}

/** Map a simplified posture preset to a `BotHomeAutonomy` block. */
export function postureToAutonomy(posture: AutonomicPosture): AutonomicAutonomyConfig {
  if (posture === "read-only") {
    return {
      defaultAction: "deny",
      tools: {
        allow: [...READ_ONLY_TOOLS],
        deny: [...STRICT_APPROVAL_TOOLS],
      },
    };
  }
  if (posture === "scoped") {
    return {
      defaultAction: "deny",
      tools: {
        allow: [...READ_ONLY_TOOLS],
        requireApproval: [...SCOPED_APPROVAL_TOOLS],
        deny: ["shell-execute"],
      },
    };
  }
  return {
    defaultAction: "deny",
    tools: {
      allow: [...READ_ONLY_TOOLS],
      requireApproval: [...STRICT_APPROVAL_TOOLS],
    },
  };
}

/** Infer the closest UI posture preset from a stored `AutonomicPolicySummary`. */
export function policySummaryToPosture(summary: AutonomicPolicySummary | null): AutonomicPosture {
  if (!summary) return "read-only";
  if (summary.requireApprovalTools.includes("shell-execute")) return "approval-required";
  if (summary.requireApprovalTools.length > 0) return "scoped";
  return "read-only";
}

/** Human-readable label for a posture preset. */
export function postureLabel(summary: AutonomicPolicySummary | null): string {
  if (!summary) return "External ledger";
  const posture = policySummaryToPosture(summary);
  if (posture === "approval-required") return "Approval required";
  if (posture === "scoped") return "Scoped tools";
  return "Read-only";
}

/** Human-readable trigger summary shown on cards and detail headers. */
export function formatTriggerSummary(trigger: AutonomicTriggerConfig | null, schedule: string | null): string {
  if (!trigger) return schedule ? `Cron: ${schedule}` : "External";
  if (trigger.mode === "schedule") return trigger.schedule ? `Cron: ${trigger.schedule}` : "Schedule";
  if (trigger.mode === "event") return trigger.event ? `Event: ${trigger.event}` : "Event rule";
  return "Manual";
}

/** Status badge label and tone for an Autonomic card or sidebar row. */
export function autonomicStatusBadge(entry: AutonomicEntry): { label: string; tone: InboxBadgeTone } {
  const attn = entry.summary.pendingGateCount + entry.summary.needsYouCount;
  if (attn > 0) return { label: `${attn} pending`, tone: "warn" };
  if (entry.summary.pendingWaitCount > 0) return { label: `${entry.summary.pendingWaitCount} waiting`, tone: "io" };
  if (entry.processRunning) return { label: "Running", tone: "accent" };
  if (entry.status === "paused") return { label: "Paused", tone: "neutral" };
  if (entry.status === "external") return { label: "External", tone: "neutral" };
  return { label: "Active", tone: "ok" };
}

/** Validate the client-side draft before posting to `/api/autonomics`. */
export function validateAutonomicDraft(input: {
  readonly id: string;
  readonly name: string;
  readonly triggerMode: AutonomicTriggerMode;
  readonly schedule: string;
  readonly eventName: string;
  readonly editing: boolean;
}): string | null {
  if (!input.name.trim()) return "Name is required.";
  if (!input.editing && !AUTONOMIC_ID_RE.test(input.id.trim())) {
    return "ID must be 1–64 lowercase letters, digits, hyphens, or underscores.";
  }
  if (input.triggerMode === "schedule" && !input.schedule.trim()) {
    return "Schedule trigger requires a 5-field cron expression.";
  }
  if (input.triggerMode === "event" && !input.eventName.trim()) {
    return "Event trigger requires an event name (e.g. github.pr.opened).";
  }
  return null;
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

export async function fetchAutonomics(
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<AutonomicApiResult<{ autonomics: readonly AutonomicEntry[] }>> {
  try {
    const res = await fetcher(`${baseUrl}/api/autonomics`, { method: "GET" });
    if (!res.ok) {
      const err = await parseError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as { autonomics: readonly AutonomicEntry[] };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function createAutonomicApi(
  payload: AutonomicMutationPayload,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<AutonomicApiResult<{ autonomic: AutonomicEntry }>> {
  try {
    const res = await fetcher(`${baseUrl}/api/autonomics`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await parseError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as { autonomic: AutonomicEntry };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function updateAutonomicApi(
  id: string,
  payload: AutonomicMutationPayload,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<AutonomicApiResult<{ autonomic: AutonomicEntry }>> {
  try {
    const res = await fetcher(`${baseUrl}/api/autonomics/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await parseError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as { autonomic: AutonomicEntry };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function deleteAutonomicApi(
  id: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<AutonomicApiResult<{ deleted: boolean; id: string }>> {
  try {
    const res = await fetcher(`${baseUrl}/api/autonomics/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      const err = await parseError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as { deleted: boolean; id: string };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runAutonomicApi(
  id: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<AutonomicApiResult<{ triggered: boolean; runId: string; agentId: string }>> {
  try {
    const res = await fetcher(`${baseUrl}/api/autonomics/${encodeURIComponent(id)}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    if (!res.ok) {
      const err = await parseError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as { triggered: boolean; runId: string; agentId: string };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function simulateTriggerApi(
  input: { readonly ruleId?: string; readonly maxSamples?: number },
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<AutonomicApiResult<TriggerSimulationResponse>> {
  try {
    const res = await fetcher(`${baseUrl}/api/bot-inbox/triggers/simulate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const err = await parseError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as TriggerSimulationResponse;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

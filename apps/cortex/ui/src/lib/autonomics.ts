/**
 * Pure helpers, policy posture presets, and HTTP client for the Cortex
 * Autonomics (`/autonomics`) create & manage flow.
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import type { InboxBadgeTone } from "./bot-inbox.js";
import { cronProblem } from "./gateway-schedules.js";
import { TOOL_POSTURE_OPTIONS, type ToolPosture } from "./tool-posture.js";
import type { BotRole, BotTeamConfig } from "./fleet-team.js";
import type { BotWorkerRecord } from "./bot-workers.js";
import type { ActiveWorkerWait } from "./bot-worker-wakeup.js";
export type { ToolPosture } from "./tool-posture.js";
export type { SimulateTriggerResponse as TriggerSimulationResponse } from "./trigger-simulation.js";

/** Supported trigger modes for an Autonomic. */
export type AutonomicTriggerMode = "manual" | "schedule" | "event";

/** Unified 3-mode Tool Posture reused across Cortex Chat and Autonomics. */
export type AutonomicPosture = ToolPosture;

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

/** Per-bot notification preferences stored in `cortex_agents.config.notifications`. */
export interface AutonomicNotificationsConfig {
  readonly muted: boolean;
}

/** Per-run / daily spend and token caps stored in `cortex_agents.config.budget`. */
export interface AutonomicBudgetConfig {
  readonly costLimit?: number;
  readonly dailyCostLimit?: number;
  readonly tokenLimit?: number;
}

/** Memory defaults stored in `cortex_agents.config.memory`. */
export interface AutonomicMemoryConfig {
  readonly enabled: boolean;
  readonly pinnedCore: boolean;
  readonly autoTidy: boolean;
}

/** Model capability tier profile matching `@reactive-agents/reasoning` `TIER_PROFILES`. */
export type AutonomicTierProfile = "local" | "mid" | "large" | "frontier";

/** Declarative fail-closed network egress policy matching `@reactive-agents/runtime` `NetworkEgressPolicyOptions`. */
export interface AutonomicEgressConfig {
  readonly allowOutbound?: boolean;
  readonly allowPrivate?: boolean;
  readonly allowedHosts?: readonly string[];
  readonly deniedHosts?: readonly string[];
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
  readonly toolPosture?: ToolPosture;
  readonly provider: string | null;
  readonly model: string | null;
  readonly strategy?: string | null;
  readonly tierProfile?: AutonomicTierProfile | null;
  readonly egress?: AutonomicEgressConfig | null;
  readonly maxIterations?: number;
  readonly askBeforeRiskyTools?: boolean;
  readonly dynamicSubAgents?: boolean;
  readonly budget?: AutonomicBudgetConfig | null;
  readonly memory?: AutonomicMemoryConfig;
  readonly notifications?: AutonomicNotificationsConfig;
  readonly mcpServerIds?: readonly string[];
  readonly systemPrompt: string | null;
  readonly prompt: string | null;
  readonly trigger: AutonomicTriggerConfig | null;
  readonly schedule: string | null;
  readonly homeSessionId?: string | null;
  readonly role?: BotRole;
  readonly teamConfig?: BotTeamConfig | null;
  readonly workers?: readonly BotWorkerRecord[];
  readonly activeWorkerWaits?: readonly ActiveWorkerWait[];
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
  readonly systemPrompt?: string | null;
  readonly prompt?: string | null;
  readonly provider?: string;
  readonly model?: string | null;
  readonly strategy?: string | null;
  readonly tierProfile?: AutonomicTierProfile | null;
  readonly egress?: AutonomicEgressConfig | null;
  readonly maxIterations?: number;
  readonly askBeforeRiskyTools?: boolean;
  readonly dynamicSubAgents?: boolean;
  readonly role?: BotRole;
  readonly budget?: AutonomicBudgetConfig | null;
  readonly memory?: AutonomicMemoryConfig;
  readonly notifications?: AutonomicNotificationsConfig;
  readonly mcpServerIds?: readonly string[];
  readonly enabled?: boolean;
  readonly toolPosture?: ToolPosture;
  readonly autonomy?: AutonomicAutonomyConfig;
  readonly trigger?: AutonomicTriggerConfig;
}

export type AutonomicApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly code?: string };

export const AUTONOMIC_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const POSTURE_OPTIONS = TOOL_POSTURE_OPTIONS;

export const TRIGGER_MODE_OPTIONS = [
  {
    value: "manual",
    label: "Manual",
    description: "Run on demand from Cortex or CLI",
  },
  {
    value: "schedule",
    label: "Schedule",
    description: "Run on a recurring preset or custom cron",
  },
  {
    value: "event",
    label: "Event rule",
    description: "React to StimulusPipeline events",
  },
] as const;

export type SchedulePresetId =
  | "every-15m"
  | "hourly"
  | "daily-9am"
  | "weekdays-9am"
  | "weekly-mon-9am"
  | "custom";

export interface SchedulePresetOption {
  readonly value: SchedulePresetId;
  readonly label: string;
  readonly cron: string;
  readonly description: string;
}

/** Friendly schedule presets over 5-field cron expressions. */
export const SCHEDULE_PRESETS: readonly SchedulePresetOption[] = [
  {
    value: "every-15m",
    label: "Every 15 minutes",
    cron: "*/15 * * * *",
    description: "Runs at :00, :15, :30, and :45",
  },
  {
    value: "hourly",
    label: "Every hour",
    cron: "0 * * * *",
    description: "Runs at the top of every hour",
  },
  {
    value: "daily-9am",
    label: "Daily at 9:00 AM",
    cron: "0 9 * * *",
    description: "Runs once every day at 09:00",
  },
  {
    value: "weekdays-9am",
    label: "Weekdays at 9:00 AM",
    cron: "0 9 * * 1-5",
    description: "Runs Monday through Friday at 09:00",
  },
  {
    value: "weekly-mon-9am",
    label: "Weekly on Monday at 9:00 AM",
    cron: "0 9 * * 1",
    description: "Runs every Monday at 09:00",
  },
  {
    value: "custom",
    label: "Custom cron",
    cron: "",
    description: "Enter a 5-field cron expression",
  },
];

/** Map a saved 5-field cron expression back to its matching preset, or `"custom"`. */
export function schedulePresetForCron(cron: string | undefined | null): SchedulePresetId {
  const normalized = (cron ?? "").trim().replace(/\s+/g, " ");
  const hit = SCHEDULE_PRESETS.find((p) => p.cron !== "" && p.cron === normalized);
  return hit ? hit.value : "custom";
}

/** Return the cron expression for a preset (or keep `customCron` when `"custom"`). */
export function cronForPreset(preset: SchedulePresetId, customCron: string): string {
  const found = SCHEDULE_PRESETS.find((p) => p.value === preset);
  if (found && found.cron !== "") return found.cron;
  return customCron.trim().replace(/\s+/g, " ");
}

/** Friendly label for a cron expression when it matches a preset. */
export function describeCron(cron: string): string {
  const normalized = cron.trim().replace(/\s+/g, " ");
  const hit = SCHEDULE_PRESETS.find((p) => p.cron !== "" && p.cron === normalized);
  return hit ? hit.label : `Cron: ${normalized}`;
}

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

/** Map a unified {@link ToolPosture} to a `BotHomeAutonomy` block. */
export function postureToAutonomy(posture: AutonomicPosture): AutonomicAutonomyConfig {
  if (posture === "auto" || posture === "answer-for-me" || posture === "require-approval") {
    return {
      defaultAction: "allow",
      tools: {
        requireApproval: [...STRICT_APPROVAL_TOOLS],
      },
    };
  }
  if (posture === "edits-only") {
    return {
      defaultAction: "allow",
      tools: {
        allow: [...READ_ONLY_TOOLS, "file-edit", "file-write"],
        requireApproval: STRICT_APPROVAL_TOOLS.filter((t) => t !== "file-edit" && t !== "file-write"),
      },
    };
  }
  if (posture === "read-only") {
    return {
      defaultAction: "allow",
      tools: {
        deny: [...STRICT_APPROVAL_TOOLS],
      },
    };
  }
  return {
    defaultAction: "deny",
    tools: {
      allow: [...READ_ONLY_TOOLS],
      requireApproval: [...SCOPED_APPROVAL_TOOLS],
    },
  };
}

/** Infer the unified posture from a stored `AutonomicPolicySummary` (backwards compat). */
export function policySummaryToPosture(summary: AutonomicPolicySummary | null): AutonomicPosture {
  if (!summary) return "explicit";
  if (summary.defaultAction === "allow" && summary.requireApprovalTools.length > 0) return "auto";
  if (summary.deniedTools.length > 0 && summary.requireApprovalTools.length === 0) return "read-only";
  if (summary.requireApprovalTools.length > 0) return "explicit";
  return "read-only";
}

/** Human-readable label for a posture preset. */
export function postureLabel(summary: AutonomicPolicySummary | null, explicitPosture?: ToolPosture): string {
  if (!summary && !explicitPosture) return "External ledger";
  const posture = explicitPosture ?? policySummaryToPosture(summary);
  const opt = TOOL_POSTURE_OPTIONS.find((o) => o.value === posture);
  return opt ? opt.label : "Explicit";
}

/**
 * Resolve the effective trigger mode when opening an existing autonomic for editing.
 * Fixes the fallback bug where a scheduled bot (e.g. `crypto-bot` with a 15-minute cron)
 * missing explicit `trigger.mode` metadata previously defaulted to `"manual"`.
 */
export function resolveAutonomicTriggerMode(
  entry: Pick<AutonomicEntry, "trigger" | "schedule">,
): AutonomicTriggerMode {
  if (entry.trigger?.mode === "schedule") return "schedule";
  if (entry.trigger?.mode === "event") return "event";
  if (entry.schedule?.trim()) return "schedule";
  return "manual";
}

/** Human-readable trigger summary shown on cards and detail headers. */
export function formatTriggerSummary(trigger: AutonomicTriggerConfig | null, schedule: string | null): string {
  if (!trigger) return schedule ? describeCron(schedule) : "External";
  if (trigger.mode === "schedule") return trigger.schedule ? describeCron(trigger.schedule) : "Schedule";
  if (trigger.mode === "event") return trigger.event ? `Event: ${trigger.event}` : "Event rule";
  if (schedule?.trim()) return describeCron(schedule);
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
  if (input.triggerMode === "schedule") {
    const problem = cronProblem(input.schedule);
    if (problem) return problem;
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

/**
 * Pure helpers and HTTP client for Dynamic Subagent Workers (Item 179).
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import type { InboxBadgeTone } from "./bot-inbox.js";
import type { ToolPosture } from "./tool-posture.js";

/** Lifecycle status of a dynamic subagent worker. */
export type BotWorkerStatus =
  | "running"
  | "idle"
  | "waiting"
  | "completed"
  | "failed"
  | "stopped";

/** Persisted dynamic subagent worker attached to a parent Bot. */
export interface BotWorkerRecord {
  readonly id: string;
  readonly parentBotId: string;
  readonly name: string;
  readonly slug: string;
  readonly sessionId: string;
  readonly status: BotWorkerStatus;
  readonly provider: string;
  readonly model: string | null;
  readonly toolPosture: ToolPosture;
  readonly budgetCapUsd?: number;
  readonly costUsd: number;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly parentRunId?: string | null;
  readonly subAgentId?: string | null;
  readonly tokensUsed?: number;
  readonly attempts?: number;
  readonly continuedFrom?: string | null;
}

/** Payload sent to `POST /api/autonomics/:id/workers`. */
export interface SpawnBotWorkerPayload {
  readonly name: string;
  readonly slug?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly toolPosture?: ToolPosture;
  readonly budgetCapUsd?: number;
  readonly systemPrompt?: string;
}

export type BotWorkerApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly code?: string };

const POSTURE_RANK: Readonly<Record<ToolPosture, number>> = {
  "read-only": 0,
  "require-approval": 1,
  "edits-only": 2,
  explicit: 2,
  auto: 3,
  "answer-for-me": 4,
};

const ALL_POSTURES: readonly ToolPosture[] = [
  "read-only",
  "require-approval",
  "edits-only",
  "explicit",
  "auto",
  "answer-for-me",
];

/** Allowed child postures under monotonic `child ⊆ parent` narrowing. */
export function allowedChildPostures(parentPosture: ToolPosture): readonly ToolPosture[] {
  const parentRank = POSTURE_RANK[parentPosture] ?? 0;
  return ALL_POSTURES.filter((p) => POSTURE_RANK[p] <= parentRank);
}

/** Slugify a human-readable worker name into a lowercase URL-safe slug. */
export function slugifyWorkerName(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_]+$/, "")
    .slice(0, 64);
}

/** Shorten a provider/model pair into a compact whisper-quiet sidebar badge. */
export function compactModelBadge(provider: string | null | undefined, model: string | null | undefined): string {
  const m = (model ?? "").trim();
  if (m) {
    // Strip dated suffix e.g. claude-sonnet-4-20250514 -> sonnet-4
    const noDate = m.replace(/-\d{8}$/, "");
    const stripped = noDate.replace(/^claude-/, "").replace(/^gemini-/, "").replace(/^gpt-/, "gpt-");
    return stripped.length > 16 ? `${stripped.slice(0, 15)}…` : stripped;
  }
  const p = (provider ?? "").trim();
  return p || "default";
}

/** Human-readable status label for a worker pill. */
export function workerStatusLabel(status: BotWorkerStatus): string {
  switch (status) {
    case "running":
      return "Running";
    case "waiting":
      return "Waiting";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
    case "idle":
    default:
      return "Idle";
  }
}

/** Semantic kit `Badge` tone for a worker status. */
export function workerStatusTone(status: BotWorkerStatus): InboxBadgeTone {
  switch (status) {
    case "running":
      return "accent";
    case "waiting":
      return "warn";
    case "completed":
      return "ok";
    case "failed":
      return "bad";
    case "stopped":
    case "idle":
    default:
      return "neutral";
  }
}

/** Default visible cap for completed/non-running workers in the sidebar tree. */
export const DEFAULT_VISIBLE_COMPLETED_WORKERS = 4;

/** Whether a worker is actively running or waiting and must never be hidden or bulk-cleared. */
export function isWorkerActive(worker: BotWorkerRecord): boolean {
  return worker.status === "running" || worker.status === "waiting";
}

/** Whether a worker can be archived/cleared without stopping first. */
export function isWorkerClearable(worker: BotWorkerRecord): boolean {
  return worker.status !== "running";
}

function normalizeWorkerNameKey(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const cleaned = trimmed.replace(/-[0-9a-f]{6,8}$/i, "").trim();
  return (cleaned || trimmed).toLowerCase();
}

/**
 * Defensively collapse any `BotWorkerRecord` rows linked by `continuedFrom`,
 * canonical `subAgentId`/`id`/`sessionId`, or normalized name within the same
 * parent run/bot (when a prior attempt settled) into a single canonical worker
 * row with cumulative tokens/cost/attempts and the latest attempt's status.
 */
export function collapseContinuedWorkers(
  workers: readonly BotWorkerRecord[],
): readonly BotWorkerRecord[] {
  if (workers.length <= 1) return workers;
  const chronological = [...workers].sort((a, b) => a.createdAt - b.createdAt);
  const byCanonicalId = new Map<string, BotWorkerRecord>();
  const refToCanonical = new Map<string, string>();
  const byScopeName = new Map<string, string>();

  const scopeNameKey = (w: BotWorkerRecord): string => {
    const norm = normalizeWorkerNameKey(w.name || w.slug);
    if (!norm) return "";
    const scope = w.parentRunId?.trim() || w.parentBotId;
    return `${scope}::${norm}`;
  };

  const registerRefs = (w: BotWorkerRecord, canonicalId: string): void => {
    refToCanonical.set(w.id, canonicalId);
    if (w.sessionId) refToCanonical.set(w.sessionId, canonicalId);
    if (w.subAgentId) refToCanonical.set(w.subAgentId, canonicalId);
    if (w.continuedFrom) refToCanonical.set(w.continuedFrom, canonicalId);
    const snk = scopeNameKey(w);
    if (snk) byScopeName.set(snk, canonicalId);
  };

  for (const w of chronological) {
    const parentRef = w.continuedFrom?.trim();
    let existingCanonical =
      (parentRef ? refToCanonical.get(parentRef) : undefined) ??
      (w.subAgentId ? refToCanonical.get(w.subAgentId) : undefined) ??
      (w.sessionId ? refToCanonical.get(w.sessionId) : undefined) ??
      refToCanonical.get(w.id);

    if (!existingCanonical) {
      const snk = scopeNameKey(w);
      const candidateId = snk ? byScopeName.get(snk) : undefined;
      if (candidateId) {
        const candidate = byCanonicalId.get(candidateId);
        if (candidate && (candidate.status !== "running" || parentRef !== undefined)) {
          existingCanonical = candidateId;
        }
      }
    }

    if (!existingCanonical) {
      byCanonicalId.set(w.id, w);
      registerRefs(w, w.id);
      continue;
    }

    const prev = byCanonicalId.get(existingCanonical)!;
    const mergedTokens = (prev.tokensUsed ?? 0) + (w.tokensUsed ?? 0);
    const mergedAttempts = (prev.attempts ?? 1) + (w.attempts ?? 1);
    const mergedCost = prev.costUsd + w.costUsd;
    const useIncomingStatus =
      w.status === "running" ||
      (prev.status !== "running" && w.lastActiveAt >= prev.lastActiveAt);

    const merged: BotWorkerRecord = {
      ...prev,
      status: useIncomingStatus ? w.status : prev.status,
      lastActiveAt: Math.max(prev.lastActiveAt, w.lastActiveAt),
      costUsd: mergedCost,
      ...(mergedTokens > 0 ? { tokensUsed: mergedTokens } : {}),
      ...(mergedAttempts > 1 ? { attempts: mergedAttempts } : {}),
      ...(prev.continuedFrom || w.continuedFrom
        ? { continuedFrom: prev.continuedFrom ?? w.continuedFrom }
        : {}),
    };
    byCanonicalId.set(existingCanonical, merged);
    registerRefs(w, existingCanonical);
  }

  return [...byCanonicalId.values()];
}

/**
 * Partition a Bot's workers for the sidebar tree:
 * always shows all active/running workers + up to `maxCompleted` (default 4)
 * most recent non-active workers unless `showAll` is true.
 */
export function partitionVisibleWorkers(
  workers: readonly BotWorkerRecord[],
  options: { readonly maxCompleted?: number; readonly showAll?: boolean } = {},
): {
  readonly visible: readonly BotWorkerRecord[];
  readonly hiddenCount: number;
  readonly clearableCount: number;
  readonly activeCount: number;
  readonly completedCount: number;
} {
  const maxCompleted = options.maxCompleted ?? DEFAULT_VISIBLE_COMPLETED_WORKERS;
  const active: BotWorkerRecord[] = [];
  const rest: BotWorkerRecord[] = [];
  let clearableCount = 0;

  for (const w of workers) {
    if (isWorkerClearable(w)) clearableCount += 1;
    if (isWorkerActive(w)) active.push(w);
    else rest.push(w);
  }

  if (options.showAll || rest.length <= maxCompleted) {
    return {
      visible: [...active, ...rest],
      hiddenCount: 0,
      clearableCount,
      activeCount: active.length,
      completedCount: rest.length,
    };
  }

  return {
    visible: [...active, ...rest.slice(0, maxCompleted)],
    hiddenCount: rest.length - maxCompleted,
    clearableCount,
    activeCount: active.length,
    completedCount: rest.length,
  };
}

/** Whether the header action button should offer Resume instead of Stop. */
export function workerCanResume(status: BotWorkerStatus): boolean {
  return status === "stopped" || status === "completed" || status === "failed";
}

/** Compact tabular-nums elapsed age (`45s`, `5m`, `2h`, `3d`). */
export function formatWorkerElapsed(ts: number | null | undefined, now = Date.now()): string {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

/** Slim breadcrumb label for a worker drill-in header. */
export function workerBreadcrumbText(parentName: string, workerSlug: string): string {
  return `${parentName} / ${workerSlug}`;
}

/**
 * Reconcile per-bot sidebar collapse state: preserves explicit user collapses,
 * but auto-expands a Bot's worker tree whenever a new worker spawns or an
 * active/running worker appears so live subagents are immediately visible.
 */
export function reconcileWorkerTreeCollapse(params: {
  readonly collapsedByBot: Readonly<Record<string, boolean>>;
  readonly seenWorkerIdsByBot: Readonly<Record<string, readonly string[]>>;
  readonly bots: readonly { readonly id: string; readonly workers: readonly BotWorkerRecord[] }[];
}): {
  readonly collapsedByBot: Record<string, boolean>;
  readonly seenWorkerIdsByBot: Record<string, readonly string[]>;
  readonly changed: boolean;
} {
  let changed = false;
  const nextCollapsed: Record<string, boolean> = { ...params.collapsedByBot };
  const nextSeen: Record<string, readonly string[]> = { ...params.seenWorkerIdsByBot };

  for (const bot of params.bots) {
    const prevIds = new Set(params.seenWorkerIdsByBot[bot.id] ?? []);
    const curIds = bot.workers.map((w) => w.id);
    const hasNewWorker = curIds.some((id) => !prevIds.has(id));
    const hasRunning = bot.workers.some((w) => w.status === "running");

    if (prevIds.size !== curIds.length || hasNewWorker) {
      nextSeen[bot.id] = curIds;
      changed = true;
    }

    // Auto-expand when a new worker spawns (or when a running worker appears for a collapsed bot).
    if (nextCollapsed[bot.id] === true && (hasNewWorker || (prevIds.size === 0 && hasRunning))) {
      nextCollapsed[bot.id] = false;
      changed = true;
    }
  }

  return { collapsedByBot: nextCollapsed, seenWorkerIdsByBot: nextSeen, changed };
}

// ─── HTTP Client ───

type ApiFetcher = (input: string, init?: RequestInit) => Promise<Response>;

async function parseWorkerError(res: Response): Promise<{ error: string; code?: string }> {
  try {
    const body = (await res.json()) as { error?: unknown; code?: unknown };
    const error = typeof body.error === "string" && body.error.trim() ? body.error : `Request failed (${res.status})`;
    return typeof body.code === "string" ? { error, code: body.code } : { error };
  } catch {
    return { error: `Request failed (${res.status})` };
  }
}

export async function fetchBotWorkers(
  botId: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<BotWorkerApiResult<{ botId: string; workers: readonly BotWorkerRecord[] }>> {
  try {
    const res = await fetcher(`${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/workers`, {
      method: "GET",
    });
    if (!res.ok) {
      const err = await parseWorkerError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as { botId: string; workers: readonly BotWorkerRecord[] };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function spawnBotWorkerApi(
  botId: string,
  payload: SpawnBotWorkerPayload,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<BotWorkerApiResult<{ worker: BotWorkerRecord }>> {
  try {
    const res = await fetcher(`${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/workers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await parseWorkerError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as { worker: BotWorkerRecord };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function stopBotWorkerApi(
  botId: string,
  workerId: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<BotWorkerApiResult<{ worker: BotWorkerRecord }>> {
  try {
    const res = await fetcher(
      `${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/workers/${encodeURIComponent(workerId)}/stop`,
      { method: "POST" },
    );
    if (!res.ok) {
      const err = await parseWorkerError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as { worker: BotWorkerRecord };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function resumeBotWorkerApi(
  botId: string,
  workerId: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<BotWorkerApiResult<{ worker: BotWorkerRecord }>> {
  try {
    const res = await fetcher(
      `${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/workers/${encodeURIComponent(workerId)}/resume`,
      { method: "POST" },
    );
    if (!res.ok) {
      const err = await parseWorkerError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as { worker: BotWorkerRecord };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function archiveBotWorkerApi(
  botId: string,
  workerId: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<BotWorkerApiResult<{ archived: boolean; id: string; archivedAt: number }>> {
  try {
    const res = await fetcher(
      `${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/workers/${encodeURIComponent(workerId)}/archive`,
      { method: "POST" },
    );
    if (!res.ok) {
      const err = await parseWorkerError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as { archived: boolean; id: string; archivedAt: number };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function clearCompletedWorkersApi(
  botId: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<BotWorkerApiResult<{ botId: string; clearedCount: number; clearedIds: readonly string[] }>> {
  try {
    const res = await fetcher(
      `${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/workers/clear-completed`,
      { method: "POST" },
    );
    if (!res.ok) {
      const err = await parseWorkerError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as {
      botId: string;
      clearedCount: number;
      clearedIds: readonly string[];
    };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function deleteBotWorkerApi(
  botId: string,
  workerId: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<BotWorkerApiResult<{ deleted: boolean; id: string }>> {
  try {
    const res = await fetcher(
      `${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/workers/${encodeURIComponent(workerId)}`,
      { method: "DELETE" },
    );
    if (!res.ok) {
      const err = await parseWorkerError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as { deleted: boolean; id: string };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

/** Response from `POST /api/autonomics/:id/workers/:workerId/steer`. */
export interface SteerBotWorkerResponse {
  readonly accepted: true;
  readonly id: string;
  readonly workerId: string;
  readonly subAgentId: string | null;
  readonly target: "runtime-child" | "worker-session";
}

/** Response from `POST /api/autonomics/:id/workers/:workerId/continue`. */
export interface ContinueBotWorkerResponse {
  readonly ok: true;
  readonly mode: "live-snapshot" | "seeded-session";
  readonly resumedLive: boolean;
  readonly fallbackReason?: string;
  readonly worker: BotWorkerRecord;
  readonly sessionId: string;
  readonly continuedFrom: string;
  readonly childId?: string;
  readonly reply?: string;
  readonly started: boolean;
}

/** Steer a currently running dynamic subagent worker via `POST /api/autonomics/:id/workers/:workerId/steer`. */
export async function steerBotWorkerApi(
  botId: string,
  workerId: string,
  text: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<BotWorkerApiResult<SteerBotWorkerResponse>> {
  try {
    const res = await fetcher(
      `${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/workers/${encodeURIComponent(workerId)}/steer`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      },
    );
    if (!res.ok) {
      const err = await parseWorkerError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as SteerBotWorkerResponse;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

/** Continue a finished subagent worker via `POST /api/autonomics/:id/workers/:workerId/continue`. */
export async function continueBotWorkerApi(
  botId: string,
  workerId: string,
  message: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<BotWorkerApiResult<ContinueBotWorkerResponse>> {
  try {
    const res = await fetcher(
      `${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/workers/${encodeURIComponent(workerId)}/continue`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message }),
      },
    );
    if (!res.ok) {
      const err = await parseWorkerError(res);
      return { ok: false, status: res.status, ...err };
    }
    const data = (await res.json()) as ContinueBotWorkerResponse;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

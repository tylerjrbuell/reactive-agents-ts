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

const POSTURE_ORDER: readonly ToolPosture[] = ["read-only", "explicit", "auto"];

/** Allowed child postures under monotonic `child ⊆ parent` narrowing. */
export function allowedChildPostures(parentPosture: ToolPosture): readonly ToolPosture[] {
  const idx = POSTURE_ORDER.indexOf(parentPosture);
  return POSTURE_ORDER.slice(0, idx < 0 ? 1 : idx + 1);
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

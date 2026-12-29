/**
 * Pure helpers and HTTP client for the Bot Workspace & Dedicated Bot Home Chat
 * (Issue #470, Slice A).
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import type { InboxBadgeTone } from "./bot-inbox.js";
import type { FleetDelegationBatch } from "./fleet-team.js";

/** Tabs inside a selected Bot's Workspace on `/autonomics?agentId=<id>`. */
export type BotWorkspaceTab = "home-chat" | "team" | "config";

/** Compact autonomous run outcome card returned by `GET /api/autonomics/:id/home-chat`. */
export interface BotAutonomousRunCard {
  readonly runId: string;
  readonly agentId: string;
  readonly status: string;
  readonly ending: string | null;
  readonly startedAt: number;
  readonly completedAt: number | null;
  readonly durationMs: number | null;
  readonly tokensUsed: number;
  readonly costUsd: number;
  readonly costComplete: boolean;
  readonly provider: string | null;
  readonly model: string | null;
  readonly triggerLabel: string;
  readonly triggerKind: string | null;
  readonly summary: string;
}

/** Response payload from `GET /api/autonomics/:id/home-chat`. */
export interface BotHomeChatPayload {
  readonly botId: string;
  readonly homeSessionId: string;
  readonly created: boolean;
  readonly autonomousRuns: readonly BotAutonomousRunCard[];
  readonly delegationBatches?: readonly FleetDelegationBatch[];
}

export type BotHomeChatResult =
  | { readonly ok: true; readonly data: BotHomeChatPayload }
  | { readonly ok: false; readonly status: number; readonly error: string };

/** Resolve URL `?tab=` parameter into a valid {@link BotWorkspaceTab} (`home-chat` default). */
export function resolveBotWorkspaceTab(raw: string | null | undefined): BotWorkspaceTab {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "team") return "team";
  if (v === "config" || v === "triggers" || v === "settings") return "config";
  return "home-chat";
}

/** Format an autonomous run duration in milliseconds into a compact human string. */
export function formatRunDuration(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs)) return "Running";
  if (durationMs < 1000) return `${Math.max(0, Math.round(durationMs))}ms`;
  const secs = durationMs / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/** Format an autonomous run cost in USD, appending `+` when cost is a lower bound. */
export function formatRunCost(costUsd: number, costComplete: boolean): string {
  const safe = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
  const formatted =
    safe === 0
      ? "$0.00"
      : safe < 0.01
        ? `$${safe.toFixed(4)}`
        : `$${safe.toFixed(2)}`;
  return costComplete ? formatted : `${formatted}+`;
}

/** Semantic Badge tone for an autonomous run's status. */
export function runStatusTone(status: string): InboxBadgeTone {
  if (status === "completed") return "ok";
  if (status === "failed" || status === "error") return "bad";
  if (status === "live" || status === "running") return "accent";
  if (status === "paused" || status === "abstained" || status === "partial") return "warn";
  return "neutral";
}

/** Human-readable status label for an autonomous run card. */
export function runStatusLabel(status: string): string {
  if (status === "completed") return "Completed";
  if (status === "failed" || status === "error") return "Failed";
  if (status === "stopped" || status === "cancelled") return "Stopped";
  if (status === "live" || status === "running") return "Running";
  if (status === "paused") return "Paused";
  if (status === "abstained") return "Abstained";
  if (status === "partial") return "Partial";
  return status || "Unknown";
}

/** Truncate an autonomous run summary cleanly for compact inline cards. */
export function truncateRunSummary(text: string, maxChars = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

type ApiFetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** Fetch (or lazily provision) a Bot's canonical Home Chat session and recent autonomous runs. */
export async function fetchBotHomeChat(
  botId: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<BotHomeChatResult> {
  try {
    const res = await fetcher(
      `${baseUrl}/api/autonomics/${encodeURIComponent(botId)}/home-chat`,
      { method: "GET" },
    );
    if (!res.ok) {
      let message = `Request failed (${res.status})`;
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === "string" && body.error.trim()) message = body.error;
      } catch {
        // ignore JSON parse failure on error body
      }
      return { ok: false, status: res.status, error: message };
    }
    const data = (await res.json()) as BotHomeChatPayload;
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: typeof err === "object" && err !== null && "message" in err ? String((err as { message?: unknown }).message) : String(err),
    };
  }
}

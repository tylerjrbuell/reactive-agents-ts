/**
 * Pure grouping, pagination, and tabular-time formatting helpers for the
 * unboxed Orca-style 3rd right pane (`BotInspectorOverview.svelte`).
 */
import type { AutonomicEntry } from "./autonomics.js";
import type { BotAutonomousRunCard } from "./bot-home-chat.js";
import {
  isTerminalRunStatus,
  resolveCanonicalAutonomousRun,
  type CanonicalRunRecord,
} from "./stores/canonical-runs.js";
import type { TriggerRecord } from "./triggers.js";

export interface GroupedBotRuns {
  readonly inProgress: readonly BotAutonomousRunCard[];
  readonly completed: readonly BotAutonomousRunCard[];
}

export interface SlicedCompletedRuns {
  readonly visible: readonly BotAutonomousRunCard[];
  readonly hiddenCount: number;
}

const ACTIVE_RUN_STATUSES = new Set(["running", "live", "queued", "pending"]);

/** Reconcile a bot's autonomous run snapshots against live canonical run records. */
export function reconcileBotAutonomousRuns(
  runs: readonly BotAutonomousRunCard[],
  canonicalRuns: Readonly<Record<string, CanonicalRunRecord>>,
  botId?: string,
): readonly BotAutonomousRunCard[] {
  const reconciled = runs.map((run) => resolveCanonicalAutonomousRun(run, canonicalRuns));
  if (!botId) return reconciled;

  const seenIds = new Set(reconciled.map((r) => r.runId));
  const synthesized: BotAutonomousRunCard[] = [];
  for (const rec of Object.values(canonicalRuns)) {
    if (rec.agentId !== botId || seenIds.has(rec.runId)) continue;
    seenIds.add(rec.runId);
    const terminal = isTerminalRunStatus(rec.status);
    synthesized.push({
      runId: rec.runId,
      agentId: rec.agentId,
      status: rec.status,
      ending: terminal ? rec.status : null,
      startedAt: rec.startedAt,
      completedAt: rec.completedAt ?? null,
      durationMs: rec.durationMs ?? null,
      tokensUsed: rec.tokensUsed,
      costUsd: rec.costUsd ?? 0,
      costComplete: rec.costComplete ?? rec.costUsd !== undefined,
      provider: null,
      model: null,
      triggerLabel: rec.triggerLabel ?? "Autonomous run",
      triggerKind: null,
      summary:
        (rec.status === "failed" ? rec.errorMessage : undefined) ??
        rec.summary ??
        rec.errorMessage ??
        (ACTIVE_RUN_STATUSES.has(rec.status) ? "Autonomous run in progress..." : rec.runId),
    });
  }

  if (synthesized.length === 0) return reconciled;
  return [...synthesized, ...reconciled].sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * Reconcile a bot's `processRunning` flag against live `canonicalRunsStore` records and
 * autonomous run snapshots so incoming WebSocket lifecycle events immediately clear stale
 * `Running` badges (or reflect newly started runs) without waiting for a manual refresh.
 */
export function reconcileBotOverviewEntry(
  entry: AutonomicEntry,
  rawRuns: readonly BotAutonomousRunCard[],
  reconciledRuns: readonly BotAutonomousRunCard[],
  canonicalRuns?: Readonly<Record<string, CanonicalRunRecord>>,
): AutonomicEntry {
  const botCanonical = canonicalRuns
    ? Object.values(canonicalRuns).filter((r) => r.agentId === entry.id)
    : [];
  const hasActiveReconciled = reconciledRuns.some((r) => ACTIVE_RUN_STATUSES.has(r.status));
  const hasActiveCanonical = botCanonical.some((r) => ACTIVE_RUN_STATUSES.has(r.status));

  if (hasActiveReconciled || hasActiveCanonical) {
    return entry.processRunning ? entry : { ...entry, processRunning: true };
  }

  if (!entry.processRunning) return entry;
  const hadActiveRaw = rawRuns.some((r) => ACTIVE_RUN_STATUSES.has(r.status));
  const settledLiveCanonical = botCanonical.some(
    (r) => r.settledLive === true && isTerminalRunStatus(r.status),
  );
  if (hadActiveRaw || settledLiveCanonical) {
    return { ...entry, processRunning: false };
  }
  return entry;
}

/** Split autonomous runs into `In progress` vs `Completed` (including failed/partial). */
export function groupBotRuns(runs: readonly BotAutonomousRunCard[]): GroupedBotRuns {
  const inProgress: BotAutonomousRunCard[] = [];
  const completed: BotAutonomousRunCard[] = [];
  for (const run of runs) {
    if (ACTIVE_RUN_STATUSES.has(run.status)) {
      inProgress.push(run);
    } else {
      completed.push(run);
    }
  }
  return { inProgress, completed };
}

/** Return the visible completed rows and how many remain behind `Show N more`. */
export function sliceCompletedRuns(
  completed: readonly BotAutonomousRunCard[],
  expanded: boolean,
  limit = 5,
): SlicedCompletedRuns {
  if (expanded || completed.length <= limit) {
    return { visible: completed, hiddenCount: 0 };
  }
  return {
    visible: completed.slice(0, limit),
    hiddenCount: completed.length - limit,
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Format a past timestamp as a compact right-aligned age (`now`, `10m`, `3h`, `2d`, `Dec 28`). */
export function formatCompactAge(timestampMs: number | null | undefined, nowMs = Date.now()): string {
  if (timestampMs === null || timestampMs === undefined || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "–";
  }
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d`;
  const d = new Date(timestampMs);
  return `${MONTHS[d.getUTCMonth()] ?? "Jan"} ${d.getUTCDate()}`;
}

/** Format a future delta in seconds into `in 6m`, `in 2h`, `in 3d`. */
function formatFutureDelta(seconds: number): string {
  const clamped = Math.max(1, Math.round(seconds));
  if (clamped < 60) return `in ${clamped}s`;
  const mins = Math.round(clamped / 60);
  if (mins < 60) return `in ${mins}m`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `in ${hrs}h`;
  const days = Math.round(hrs / 24);
  return `in ${days}d`;
}

/** Estimate the next-run countdown for a trigger row (`in 6m`, `Paused`, `On event`, `Webhook`). */
export function formatNextTriggerCountdown(trigger: TriggerRecord, nowMs = Date.now()): string {
  if (!trigger.enabled) return "Paused";
  if (trigger.kind === "event") return "On event";
  if (trigger.kind === "webhook") return "Webhook";
  if (trigger.kind === "condition") return "Condition";
  if (trigger.kind === "manual") return "Manual";

  const intervalSec = trigger.config.intervalSeconds;
  if (typeof intervalSec === "number" && Number.isFinite(intervalSec) && intervalSec > 0) {
    if (trigger.lastFiredAt && Number.isFinite(trigger.lastFiredAt)) {
      const nextAt = trigger.lastFiredAt + intervalSec * 1000;
      const remSec = Math.max(60, Math.ceil((nextAt - nowMs) / 1000));
      return formatFutureDelta(remSec);
    }
    return formatFutureDelta(intervalSec);
  }

  const cron = trigger.config.cron?.trim();
  if (cron) {
    const parts = cron.split(/\s+/);
    const minPart = parts[0] ?? "";
    const stepMatch = /^\*\/(\d+)$/.exec(minPart);
    if (stepMatch) {
      const step = Number(stepMatch[1]);
      if (Number.isFinite(step) && step > 0) {
        const nowMin = new Date(nowMs).getUTCMinutes();
        const remMin = step - (nowMin % step);
        return `in ${remMin}m`;
      }
    }
    const hrPart = parts[1] ?? "";
    const hrStep = /^\*\/(\d+)$/.exec(hrPart);
    if (hrStep) {
      const step = Number(hrStep[1]);
      if (Number.isFinite(step) && step > 0) {
        const nowHr = new Date(nowMs).getUTCHours();
        const remHr = step - (nowHr % step);
        return `in ${remHr}h`;
      }
    }
    return "Scheduled";
  }

  return "Scheduled";
}

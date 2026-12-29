/**
 * Single canonical run record store for Cortex UI (Item 344 — Split-Truth Terminal
 * State Sync).
 *
 * Ensures the `● N running ⌄` → `Agents` popover, Inspector header badge,
 * `Duration`, `Verification`, and `Calls` / `Tokens` / `Cost` counters ALL derive
 * from one authoritative state per `runId`, reconciled from:
 *   1. Initial / reconnect hydration from `/api/runs` and `/api/autonomics/:id/home-chat`
 *   2. Live lifecycle events (`run-completed`, `AgentCompleted`, `run-aborted`,
 *      `AgentAborted`, `run-paused`, `RunPaused`, `ToolCallCompleted`, `LLMRequestCompleted`)
 *   3. Assessment / trace reconciliation (`GET /api/runs/:runId/assessment`)
 *
 * Monotonicity invariant: once a run settles into a terminal status (`completed`,
 * `failed`, `stopped`, `cancelled`, `error`), a stale `running`/`live` snapshot can
 * NEVER regress it back to `"running"`.
 */
import { writable } from "svelte/store";
import { isUserStopResult, type RunCompletionLike } from "@reactive-agents/ui-core";
import type { BotAutonomousRunCard } from "../bot-home-chat.js";
import type { RunAssessmentResult } from "../run-assessment.js";

/** Canonical live/terminal state for a single Cortex run. */
export interface CanonicalRunRecord {
  readonly runId: string;
  readonly agentId?: string;
  readonly status: string;
  readonly startedAt: number;
  readonly completedAt?: number;
  readonly durationMs?: number;
  readonly tokensUsed: number;
  readonly toolCalls: number;
  readonly iterations: number;
  readonly costUsd?: number;
  readonly costComplete?: boolean;
  readonly summary?: string;
  readonly triggerLabel?: string;
  readonly errorMessage?: string;
  readonly awaitingApproval?: boolean;
  /** True when a live WebSocket terminal event settled this run in the current session. */
  readonly settledLive?: boolean;
}

const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped", "cancelled", "error"]);
const LIVE_STATUSES = new Set(["running", "live"]);

/** True when `status` is a final settled state. */
export function isTerminalRunStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL_STATUSES.has(status.toLowerCase());
}

/** Normalize disparate backend status strings into canonical UI status values. */
export function normalizeCanonicalStatus(raw: string | undefined): string {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "live" || s === "running") return "running";
  if (s === "completed" || s === "done" || s === "succeeded") return "completed";
  if (s === "failed" || s === "error" || s === "errored" || s === "timed_out") return "failed";
  if (s === "stopped" || s === "cancelled" || s === "aborted") return "stopped";
  if (s === "awaiting-approval" || s === "paused") return "awaiting-approval";
  return s || "running";
}

function mergeRecord(
  prev: CanonicalRunRecord | undefined,
  patch: Partial<CanonicalRunRecord> & { readonly runId: string },
): CanonicalRunRecord {
  const nextStatusRaw = patch.status !== undefined ? normalizeCanonicalStatus(patch.status) : prev?.status ?? "running";
  // Monotonic terminal guard: never regress a settled terminal run back to "running".
  const status =
    prev && isTerminalRunStatus(prev.status) && LIVE_STATUSES.has(nextStatusRaw)
      ? prev.status
      : nextStatusRaw;

  const startedAt = patch.startedAt ?? prev?.startedAt ?? Date.now();
  const completedAt =
    patch.completedAt ??
    prev?.completedAt ??
    (isTerminalRunStatus(status) ? Date.now() : undefined);
  const durationMs =
    patch.durationMs !== undefined && patch.durationMs > 0
      ? patch.durationMs
      : prev?.durationMs !== undefined && prev.durationMs > 0
        ? prev.durationMs
        : completedAt !== undefined && startedAt > 0
          ? Math.max(0, completedAt - startedAt)
          : undefined;

  return {
    runId: patch.runId,
    ...(patch.agentId ?? prev?.agentId ? { agentId: patch.agentId ?? prev?.agentId } : {}),
    status,
    startedAt,
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    tokensUsed: Math.max(prev?.tokensUsed ?? 0, patch.tokensUsed ?? 0),
    toolCalls: Math.max(prev?.toolCalls ?? 0, patch.toolCalls ?? 0),
    iterations: Math.max(prev?.iterations ?? 0, patch.iterations ?? 0),
    ...(patch.costUsd !== undefined
      ? { costUsd: patch.costUsd }
      : prev?.costUsd !== undefined
        ? { costUsd: prev.costUsd }
        : {}),
    ...(patch.costComplete !== undefined
      ? { costComplete: patch.costComplete }
      : prev?.costComplete !== undefined
        ? { costComplete: prev.costComplete }
        : {}),
    ...(() => {
      const candidate = patch.summary ?? prev?.summary;
      if (!candidate) return {};
      if (isTerminalRunStatus(status) && isStaleInProgressSummary(candidate)) {
        const err = patch.errorMessage ?? prev?.errorMessage;
        return status === "failed" && err ? { summary: err } : {};
      }
      return { summary: candidate };
    })(),
    ...(patch.triggerLabel ?? prev?.triggerLabel ? { triggerLabel: patch.triggerLabel ?? prev?.triggerLabel } : {}),
    ...(patch.errorMessage ?? prev?.errorMessage ? { errorMessage: patch.errorMessage ?? prev?.errorMessage } : {}),
    awaitingApproval:
      isTerminalRunStatus(status)
        ? false
        : patch.awaitingApproval ?? (status === "awaiting-approval" ? true : prev?.awaitingApproval ?? false),
    ...(patch.settledLive !== undefined || prev?.settledLive !== undefined
      ? { settledLive: patch.settledLive ?? prev?.settledLive }
      : {}),
  };
}

const STALE_IN_PROGRESS_RE = /^\s*autonomous run (?:in progress|output streams here)(?:\.{3}|…)?\s*$/i;

/** True when a run summary is only a generated placeholder (the server's `live` row copy), never real run output. */
export function isStaleInProgressSummary(text: string | undefined): boolean {
  return typeof text === "string" && STALE_IN_PROGRESS_RE.test(text);
}

function resolveTerminalSummary(
  status: string,
  primarySummary: string | undefined,
  fallbackSummary: string | undefined,
  errorMessage: string | undefined,
): string {
  if (primarySummary && !isStaleInProgressSummary(primarySummary)) return primarySummary;
  if (fallbackSummary && !isStaleInProgressSummary(fallbackSummary)) return fallbackSummary;
  if (status === "failed" || status === "error") return errorMessage?.trim() || "Run failed";
  if (status === "stopped" || status === "cancelled") return "Run stopped";
  return "";
}

/** Merge canonical run state over a `BotAutonomousRunCard` so stale snapshots immediately reflect terminal truth. */
export function resolveCanonicalAutonomousRun(
  card: BotAutonomousRunCard,
  records: Readonly<Record<string, CanonicalRunRecord>>,
): BotAutonomousRunCard & {
  readonly tokensUsed?: number;
  readonly toolCalls?: number;
  readonly iterations?: number;
  readonly awaitingApproval?: boolean;
} {
  const rec = records[card.runId];
  if (!rec) return card;
  const mergedStatus =
    isTerminalRunStatus(rec.status) && LIVE_STATUSES.has(card.status)
      ? rec.status
      : isTerminalRunStatus(card.status)
        ? card.status
        : rec.status;
  const durationMs =
    rec.durationMs !== undefined && rec.durationMs > 0
      ? rec.durationMs
      : card.durationMs;
  const completedAt = rec.completedAt ?? card.completedAt;
  const summary = isTerminalRunStatus(mergedStatus)
    ? resolveTerminalSummary(mergedStatus, rec.summary, card.summary, rec.errorMessage)
    : (rec.summary ?? card.summary);
  return {
    ...card,
    status: mergedStatus,
    summary,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(rec.costUsd !== undefined ? { costUsd: rec.costUsd } : {}),
    ...(rec.costComplete !== undefined ? { costComplete: rec.costComplete } : {}),
    ...(rec.tokensUsed > 0 ? { tokensUsed: rec.tokensUsed } : {}),
    ...(rec.toolCalls > 0 ? { toolCalls: rec.toolCalls } : {}),
    ...(rec.iterations > 0 ? { iterations: rec.iterations } : {}),
    ...(rec.awaitingApproval !== undefined ? { awaitingApproval: rec.awaitingApproval } : {}),
  };
}

function createCanonicalRunsStore() {
  const store = writable<Readonly<Record<string, CanonicalRunRecord>>>({});

  function upsert(patch: Partial<CanonicalRunRecord> & { readonly runId: string }): void {
    if (!patch.runId) return;
    store.update((map) => ({
      ...map,
      [patch.runId]: mergeRecord(map[patch.runId], patch),
    }));
  }

  function hydrateFromAutonomousRuns(runs: readonly BotAutonomousRunCard[]): void {
    if (runs.length === 0) return;
    store.update((map) => {
      const next = { ...map };
      for (const r of runs) {
        next[r.runId] = mergeRecord(next[r.runId], {
          runId: r.runId,
          ...(r.agentId ? { agentId: r.agentId } : {}),
          status: r.status,
          startedAt: r.startedAt,
          ...(r.completedAt != null ? { completedAt: r.completedAt } : {}),
          ...(r.durationMs != null ? { durationMs: r.durationMs } : {}),
          ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}),
          ...(r.costComplete !== undefined ? { costComplete: r.costComplete } : {}),
          summary: r.summary,
          triggerLabel: r.triggerLabel,
        });
      }
      return next;
    });
  }

  function hydrateFromRunRows(
    rows: readonly {
      readonly runId: string;
      readonly agentId?: string;
      readonly status: string;
      readonly startedAt?: number;
      readonly completedAt?: number | null;
      readonly durationMs?: number | null;
      readonly tokensUsed?: number;
      readonly iterationCount?: number;
      readonly costUsd?: number;
      readonly costComplete?: boolean;
      readonly errorMessage?: string | null;
    }[],
  ): void {
    if (rows.length === 0) return;
    store.update((map) => {
      const next = { ...map };
      for (const r of rows) {
        next[r.runId] = mergeRecord(next[r.runId], {
          runId: r.runId,
          ...(r.agentId ? { agentId: r.agentId } : {}),
          status: r.status,
          ...(r.startedAt !== undefined ? { startedAt: r.startedAt } : {}),
          ...(r.completedAt != null ? { completedAt: r.completedAt } : {}),
          ...(r.durationMs != null ? { durationMs: r.durationMs } : {}),
          ...(r.tokensUsed !== undefined ? { tokensUsed: r.tokensUsed } : {}),
          ...(r.iterationCount !== undefined ? { iterations: r.iterationCount } : {}),
          ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}),
          ...(r.costComplete !== undefined ? { costComplete: r.costComplete } : {}),
          ...(r.errorMessage ? { errorMessage: r.errorMessage } : {}),
        });
      }
      return next;
    });
  }

  function reconcileEvent(ev: {
    readonly type: string;
    readonly runId?: string;
    readonly agentId?: string;
    readonly ts?: number;
    readonly payload?: Record<string, unknown>;
  }): void {
    const runId = ev.runId;
    if (!runId) return;
    const p = ev.payload ?? {};
    const ts = ev.ts ?? Date.now();
    const num = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isFinite(v) ? v : undefined;

    if (ev.type === "run-started" || ev.type === "AgentStarted" || ev.type === "AgentConnected") {
      upsert({
        runId,
        ...(ev.agentId ? { agentId: ev.agentId } : {}),
        status: "running",
        startedAt: ts,
      });
      return;
    }

    if (ev.type === "run-completed" || ev.type === "AgentCompleted") {
      const success = p.success;
      const terminatedBy = typeof p.terminatedBy === "string" ? p.terminatedBy : undefined;
      const reason = typeof p.reason === "string" ? p.reason : undefined;
      const isStopped =
        terminatedBy === "user-stop" ||
        terminatedBy === "user_stop" ||
        terminatedBy === "user-stopped" ||
        terminatedBy === "terminate" ||
        reason === "user-stop" ||
        reason === "terminate" ||
        reason === "stopped" ||
        isUserStopResult(p as RunCompletionLike);
      const statusRaw =
        typeof p.status === "string"
          ? p.status
          : success === false
            ? isStopped
              ? "stopped"
              : "failed"
            : "completed";
      const errMsg =
        statusRaw === "stopped"
          ? undefined
          : typeof p.errorMessage === "string" && p.errorMessage.trim()
            ? p.errorMessage.trim()
            : typeof p.error === "string" && p.error.trim()
              ? p.error.trim()
              : undefined;
      const summaryText =
        typeof p.summary === "string" && p.summary.trim() ? p.summary.trim() : undefined;
      upsert({
        runId,
        ...(ev.agentId ? { agentId: ev.agentId } : {}),
        status: statusRaw,
        completedAt: ts,
        ...(num(p.durationMs) !== undefined ? { durationMs: num(p.durationMs) } : {}),
        ...(num(p.totalTokens) !== undefined
          ? { tokensUsed: num(p.totalTokens) }
          : num(p.tokensUsed) !== undefined
            ? { tokensUsed: num(p.tokensUsed) }
            : {}),
        ...(num(p.totalIterations) !== undefined
          ? { iterations: num(p.totalIterations) }
          : num(p.iterations) !== undefined
            ? { iterations: num(p.iterations) }
            : {}),
        ...(num(p.toolCalls) !== undefined ? { toolCalls: num(p.toolCalls) } : {}),
        ...(summaryText !== undefined ? { summary: summaryText } : {}),
        ...(errMsg !== undefined ? { errorMessage: errMsg } : {}),
        awaitingApproval: false,
        settledLive: true,
      });
      return;
    }

    if (ev.type === "run-stopped" || ev.type === "AgentStopped" || ev.type === "AgentTerminated" || ev.type === "ExecutionCancelled") {
      upsert({
        runId,
        ...(ev.agentId ? { agentId: ev.agentId } : {}),
        status: "stopped",
        completedAt: ts,
        awaitingApproval: false,
        settledLive: true,
      });
      return;
    }

    if (ev.type === "run-failed" || ev.type === "TaskFailed") {
      const errMsg =
        typeof p.errorMessage === "string" && p.errorMessage.trim()
          ? p.errorMessage.trim()
          : typeof p.error === "string" && p.error.trim()
            ? p.error.trim()
            : undefined;
      upsert({
        runId,
        ...(ev.agentId ? { agentId: ev.agentId } : {}),
        status: "failed",
        completedAt: ts,
        ...(errMsg !== undefined ? { errorMessage: errMsg } : {}),
        awaitingApproval: false,
        settledLive: true,
      });
      return;
    }

    if (ev.type === "run-aborted" || ev.type === "AgentAborted") {
      const reason = typeof p.reason === "string" ? p.reason : undefined;
      const isStopped = reason === "user-stop" || reason === "terminate" || reason === "stopped";
      upsert({
        runId,
        ...(ev.agentId ? { agentId: ev.agentId } : {}),
        status: isStopped ? "stopped" : "failed",
        completedAt: ts,
        ...(!isStopped && reason ? { errorMessage: reason } : {}),
        awaitingApproval: false,
        settledLive: true,
      });
      return;
    }

    if (ev.type === "run-paused" || ev.type === "RunPaused") {
      upsert({
        runId,
        ...(ev.agentId ? { agentId: ev.agentId } : {}),
        status: "awaiting-approval",
        awaitingApproval: true,
      });
      return;
    }

    if (ev.type === "ToolCallCompleted") {
      store.update((map) => {
        const prev = map[runId];
        return {
          ...map,
          [runId]: mergeRecord(prev, {
            runId,
            toolCalls: (prev?.toolCalls ?? 0) + 1,
          }),
        };
      });
    }
  }

  function reconcileFromAssessment(
    runId: string,
    assessment: RunAssessmentResult | null | undefined,
  ): void {
    if (!runId || !assessment) return;
    const rawOutcome = assessment.assessment?.outcome;
    const verification = assessment.verificationStatus;
    const terminalStatus =
      rawOutcome === "failed" || verification === "errored"
        ? "failed"
        : rawOutcome === "completed" || verification === "verified"
          ? "completed"
          : rawOutcome === "aborted"
            ? "stopped"
            : undefined;
    const asRec = (v: unknown): Record<string, unknown> =>
      v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    const rec = asRec(assessment);
    const metrics = asRec(assessment.assessment);
    const num = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isFinite(v) ? v : undefined;

    const durationMs = num(metrics.durationMs) ?? num(rec.durationMs);
    const tokensUsed = num(metrics.tokensUsed) ?? num(metrics.totalTokens) ?? num(rec.tokensUsed);
    const iterations = num(metrics.iterations) ?? num(metrics.iterationCount) ?? num(rec.iterations);
    const toolCalls = num(metrics.toolCalls) ?? num(metrics.toolCallCount) ?? num(rec.toolCalls);

    if (
      terminalStatus === undefined &&
      durationMs === undefined &&
      tokensUsed === undefined &&
      iterations === undefined &&
      toolCalls === undefined
    ) {
      return;
    }

    upsert({
      runId,
      ...(terminalStatus !== undefined ? { status: terminalStatus } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(tokensUsed !== undefined ? { tokensUsed } : {}),
      ...(iterations !== undefined ? { iterations } : {}),
      ...(toolCalls !== undefined ? { toolCalls } : {}),
    });
  }

  function reset(): void {
    store.set({});
  }

  return {
    subscribe: store.subscribe,
    upsert,
    hydrateFromAutonomousRuns,
    hydrateFromRunRows,
    reconcileEvent,
    reconcileFromAssessment,
    reset,
  };
}

/** Shared singleton canonical run state store across popover, Inspector, and run views. */
export const canonicalRunsStore = createCanonicalRunsStore();

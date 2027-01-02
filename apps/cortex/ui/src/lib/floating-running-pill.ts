/**
 * Pure state helper for the Orca-style floating `N running ^` pill and unified
 * popover (`Agents` | divider | `Background processes`) positioned above the
 * chat composer in BOTH regular Cortex Chat and Autonomic Home Chat.
 *
 * Combines active & recent subagent workers, standalone chat subagents, live
 * autonomous runs, running delegation legs, and active/recent background
 * processes into two cleanly separated sections.
 */
import type { StatusTone } from "@reactive-agents/ui-core";
import type { BotAutonomousRunCard } from "./bot-home-chat.js";
import {
  collapseContinuedWorkers,
  type BotWorkerRecord,
  type BotWorkerStatus,
} from "./bot-workers.js";
import { formatWaitingWorkersLabel, type ActiveWorkerWait } from "./bot-worker-wakeup.js";
import type { FleetDelegationBatch } from "./fleet-team.js";
import { collapseSubAgentLineage, type ChatSubAgent } from "./sub-agent-view.js";
import type { BackgroundProcessWire } from "./stores/process-watcher.js";
import type { PendingApprovalWire } from "./waiting-on-you.js";
import type { LiveApproval } from "./chat-live-approval.js";
import { requestLiveSteer } from "./stores/chat-steering.js";
import {
  isStaleInProgressSummary,
  isTerminalRunStatus,
  resolveCanonicalAutonomousRun,
  type CanonicalRunRecord,
} from "./stores/canonical-runs.js";
import { CORTEX_SERVER_URL } from "./constants.js";
import { previewLabelForAgentMessage } from "./agent-message-envelope.js";

/**
 * Steer an autonomous run from `SubAgentSessionSheet`: `POST /api/runs/:runId/steer { text }`
 * answers `{ ok: true }` or `{ ok: false, error }` (404 / 409 when the run is not live).
 * Never swallows non-2xx responses or network errors.
 */
export async function steerAutonomousRun(input: {
  readonly runId: string;
  readonly message: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<SteerDrilledResult> {
  const text = input.message.trim();
  if (!text) return { ok: false, error: "Guidance cannot be empty." };
  const doFetch = input.fetchImpl ?? fetch;
  try {
    const res = await doFetch(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(input.runId)}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const body = (await res.json().catch(() => null)) as { ok?: unknown; error?: unknown } | null;
    if (res.ok && body?.ok !== false) return { ok: true, message: "Guidance sent to run." };
    if (typeof body?.error === "string" && body.error !== "") return { ok: false, error: body.error };
    if (res.status === 404 || res.status === 409) return { ok: false, error: "This run is no longer live." };
    return { ok: false, error: `Could not steer run (HTTP ${res.status}).` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not steer run." };
  }
}

/** Result returned by steering a drilled sub-agent or autonomous run from `SubAgentSessionSheet`. */
export type SteerDrilledResult =
  | { readonly ok: true; readonly message: string }
  | { readonly ok: false; readonly error: string };

/**
 * Send guidance from `SubAgentSessionSheet` to the live chat steer endpoint
 * (`POST /api/chat/sessions/:sessionId/chat/steer` with `{ text, runId }`) when
 * the session is streaming, or send a follow-up turn when idle. Never swallows
 * non-2xx responses or network errors.
 */
export async function steerDrilledAgent(input: {
  readonly sessionId: string;
  readonly message: string;
  readonly sending: boolean;
  readonly runId?: string;
  readonly subAgentName?: string;
  readonly sendMessage: (text: string) => Promise<void> | void;
  readonly fetchImpl?: typeof fetch;
}): Promise<SteerDrilledResult> {
  const trimmed = input.message.trim();
  if (!trimmed) return { ok: false, error: "Guidance cannot be empty." };
  const prefixed = input.subAgentName ? `[For sub-agent ${input.subAgentName}] ${trimmed}` : trimmed;
  if (input.sending) {
    const answer = await requestLiveSteer(input.sessionId, prefixed, input.runId, input.fetchImpl);
    if (!answer.ok) {
      return { ok: false, error: answer.message || "Could not send guidance to agent." };
    }
    return { ok: true, message: "Guidance sent to agent." };
  }
  try {
    await input.sendMessage(prefixed);
    return { ok: true, message: "Message sent to agent." };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Could not send message to agent.",
    };
  }
}

/**
 * Merge `$pendingApprovals` with live `turn.liveApproval` entries streamed over Chat SSE
 * (deduplicated by `runId|gateId`) so live child pauses appear immediately in both the
 * `Agents` popover and `SubAgentSessionSheet`.
 */
export function mergeLiveTurnApprovals(
  pending: readonly PendingApprovalWire[],
  liveApprovals: readonly (LiveApproval | undefined)[],
  sessionId?: string | null,
): readonly PendingApprovalWire[] {
  if (liveApprovals.length === 0) return pending;
  const seen = new Set(pending.map((a) => `${a.runId}|${a.gateId}`));
  const merged = [...pending];
  for (const live of liveApprovals) {
    if (!live) continue;
    const key = `${live.runId}|${live.gateId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      runId: live.runId,
      agentId: sessionId || live.runId,
      gateId: live.gateId,
      toolName: live.toolName,
      args: live.args,
      ...(sessionId ? { chatSessionId: sessionId } : {}),
      ...(live.subAgent !== undefined ? { subAgent: live.subAgent } : {}),
      ...(live.pauseReasonKind !== undefined ? { pauseReasonKind: live.pauseReasonKind } : {}),
      ...(live.effect !== undefined ? { effect: live.effect } : {}),
      ...(live.reason !== undefined ? { reason: live.reason } : {}),
      ...(live.batch !== undefined ? { batch: live.batch } : {}),
      ...(live.expiredGrantId !== undefined ? { expiredGrantId: live.expiredGrantId } : {}),
      ...(live.callsUsed !== undefined ? { callsUsed: live.callsUsed } : {}),
      ...(live.maxCalls !== undefined ? { maxCalls: live.maxCalls } : {}),
      ...(live.judgeRationale !== undefined ? { judgeRationale: live.judgeRationale } : {}),
    });
  }
  return merged;
}

export type FloatingRunningTarget =
  | { readonly kind: "worker"; readonly workerId: string }
  | { readonly kind: "subagent"; readonly key: string; readonly name: string }
  | { readonly kind: "run"; readonly run: BotAutonomousRunCard }
  | { readonly kind: "delegation"; readonly batch: FleetDelegationBatch; readonly legId: string | null };

export type PopoverStatusTone = StatusTone;

/** One row inside the Agents section of the floating popover above the composer. */
export interface FloatingWorkerPopoverRow {
  readonly id: string;
  readonly kind: "worker" | "subagent" | "run" | "delegation";
  readonly name: string;
  readonly status: BotWorkerStatus | string;
  readonly tone: PopoverStatusTone;
  readonly active: boolean;
  readonly elapsedLabel: string;
  readonly summary: string;
  /** True when a child-origin or run-level approval gate is paused waiting on the user. */
  readonly needsApproval?: boolean;
  /** Optional compact token badge (e.g. `12.4k tok`). */
  readonly tokensLabel?: string;
  readonly target: FloatingRunningTarget;
}

/** One row inside the Background processes section of the floating popover. */
export interface FloatingProcessPopoverRow {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly status: string;
  readonly tone: PopoverStatusTone;
  readonly active: boolean;
  readonly elapsedLabel: string;
  readonly exitCode?: number;
  readonly lastLine: string;
  readonly canStop: boolean;
}

export interface FloatingRunningSummary {
  readonly visible: boolean;
  readonly count: number;
  readonly runningCount: number;
  readonly runningAgentCount: number;
  readonly runningProcessCount: number;
  readonly label: string;
  /** Canonical status tone for the pill dot (`running` | `attention` | `done` | `idle`). */
  readonly tone: PopoverStatusTone;
  readonly target: FloatingRunningTarget | null;
  /** Alias for `agentRows` kept for backward compatibility. */
  readonly rows: readonly FloatingWorkerPopoverRow[];
  readonly agentRows: readonly FloatingWorkerPopoverRow[];
  readonly processRows: readonly FloatingProcessPopoverRow[];
  /** True when both Agents and Background processes have rows (renders hairline divider). */
  readonly hasBothSections: boolean;
}

const LIVE_STATUSES = new Set(["running", "live"]);

/** Format elapsed milliseconds as a compact mono duration (`12s`, `3m 04s`, `1h 02m`). */
export function formatPopoverElapsed(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
  if (safe < 60) return `${safe}s`;
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  if (m < 60) return s > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h}h ${String(rm).padStart(2, "0")}m`;
}

/** Statuses that end a run; anything else on a child is still in flight. */
const SETTLED_STATUSES = new Set(["completed", "done", "failed", "error", "timed_out", "stopped", "cancelled"]);

/** A child is live while its status is not settled (so a status the UI does not know never reads as idle). */
const isLiveChildStatus = (status: string): boolean => !SETTLED_STATUSES.has(status);

/** Tone for a row; an `active` row that is not settled or waiting on the user always reads as running. */
function toneForStatus(status: string, active = false): PopoverStatusTone {
  if (status === "completed" || status === "done") return "done";
  if (status === "failed" || status === "error" || status === "timed_out") return "failed";
  if (status === "waiting" || status === "awaiting-approval" || status === "paused") return "attention";
  if (status === "stopped" || status === "cancelled") return "stopped";
  if (active || LIVE_STATUSES.has(status)) return "running";
  return "idle";
}

function formatCompactTokens(tokens: number | undefined): string | undefined {
  if (tokens === undefined || tokens <= 0) return undefined;
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k tok` : `${tokens} tok`;
}

function liveStepSummaryForSubAgent(sa: ChatSubAgent | undefined, worker?: BotWorkerRecord): string {
  if (sa) {
    const toolCalls = sa.turn.toolCalls ?? [];
    const runningTool = [...toolCalls].reverse().find((t) => t.status === "running");
    if (runningTool) return `Running ${runningTool.name}`;
    const lastTool = toolCalls.at(-1);
    if (lastTool) {
      return lastTool.status === "failed"
        ? `${lastTool.name} failed`
        : `${toolCalls.length} tool ${toolCalls.length === 1 ? "call" : "calls"} · last ${lastTool.name}`;
    }
    if (sa.status === "running") return "Thinking…";
    if (sa.status === "failed") return sa.reason || "Failed";
    if (sa.status === "done") return "Completed";
  }
  if (!worker) return "Idle";
  if (worker.status === "running") return worker.model ? `Active · ${worker.model}` : "Running…";
  if (worker.status === "waiting") return "Waiting for input";
  if (worker.status === "completed") return "Completed · open chat";
  if (worker.status === "failed") return "Failed · inspect chat";
  if (worker.status === "stopped") return "Stopped";
  return worker.model ? `Idle · ${worker.model}` : "Idle";
}

/**
 * Compute active & recent agents (workers, standalone chat subagents, autonomous
 * runs, delegation legs) and background processes for the unified floating popover.
 */
export function floatingRunningSummary(input: {
  readonly autonomousRuns: readonly BotAutonomousRunCard[];
  readonly delegationBatches: readonly FleetDelegationBatch[];
  readonly workers?: readonly BotWorkerRecord[];
  readonly subAgents?: readonly ChatSubAgent[];
  readonly activeWorkerWaits?: readonly ActiveWorkerWait[];
  readonly processes?: readonly BackgroundProcessWire[];
  readonly pendingApprovals?: readonly PendingApprovalWire[];
  readonly canonicalRuns?: Readonly<Record<string, CanonicalRunRecord>>;
  readonly now?: number;
}): FloatingRunningSummary {
  const now = input.now ?? Date.now();
  const workers = collapseContinuedWorkers(input.workers ?? []);
  const subAgents = collapseSubAgentLineage(input.subAgents ?? []);
  const activeWorkerWaits = input.activeWorkerWaits ?? [];
  const processes = input.processes ?? [];
  const pendingApprovals = input.pendingApprovals ?? [];
  const canonicalRuns = input.canonicalRuns ?? {};
  const waitingWorkerIds = new Set(activeWorkerWaits.map((w) => w.workerId));
  const pendingSubAgentNames = new Set(
    pendingApprovals.map((a) => a.subAgent).filter((s): s is string => Boolean(s)),
  );
  const pendingRunIds = new Set(pendingApprovals.map((a) => a.runId));
  const agentRows: FloatingWorkerPopoverRow[] = [];

  // Map subAgents to their persisted BotWorkerRecord by canonical identity (key, runId,
  // aliases, continuedFrom) so live tool steps appear on the worker row without duplicating
  // a standalone subagent row.
  const subAgentByWorkerId = new Map<string, ChatSubAgent>();
  const matchedSubAgentKeys = new Set<string>();
  for (const sa of subAgents) {
    const saIds = new Set<string>();
    const addSaId = (v: string | undefined) => {
      if (v && v.trim().length > 0) saIds.add(v.trim());
    };
    addSaId(sa.key);
    addSaId(sa.runId);
    addSaId(sa.continuedFrom);
    if (sa.aliases) {
      for (const a of sa.aliases) addSaId(a);
    }
    const match = workers.find(
      (w) =>
        (w.subAgentId !== null && w.subAgentId !== undefined && saIds.has(w.subAgentId)) ||
        saIds.has(w.id) ||
        saIds.has(w.sessionId) ||
        (w.continuedFrom !== null && w.continuedFrom !== undefined && saIds.has(w.continuedFrom)),
    );
    if (match) {
      subAgentByWorkerId.set(match.id, sa);
      matchedSubAgentKeys.add(sa.key);
    }
  }

  // A worker is live when its own status says so, or its child (matched by canonical runId) is still in flight.
  const isWorkerLive = (w: BotWorkerRecord): boolean => {
    if (LIVE_STATUSES.has(w.status)) return true;
    const child = subAgentByWorkerId.get(w.id);
    return child !== undefined && isLiveChildStatus(child.status) && !SETTLED_STATUSES.has(w.status) && w.status !== "waiting";
  };

  // Sort workers: running/waiting first, then most recently active (cap recent list to 8).
  const sortedWorkers = [...workers].sort((a, b) => {
    const aLive = isWorkerLive(a) ? 0 : a.status === "waiting" ? 1 : 2;
    const bLive = isWorkerLive(b) ? 0 : b.status === "waiting" ? 1 : 2;
    if (aLive !== bLive) return aLive - bLive;
    return b.lastActiveAt - a.lastActiveAt;
  });

  for (const w of sortedWorkers.slice(0, 8)) {
    const sa = subAgentByWorkerId.get(w.id);
    const active = isWorkerLive(w);
    const isWaitingForParent = waitingWorkerIds.has(w.id);
    const elapsedMs = active
      ? now - w.createdAt
      : Math.max(0, w.lastActiveAt - w.createdAt);
    const attempts = Math.max(w.attempts ?? 1, sa?.attempts ?? 1);
    const baseSummary = liveStepSummaryForSubAgent(sa, w);
    const withAttempts =
      attempts > 1 ? `${baseSummary} · ${active ? `Attempt ${attempts}` : `${attempts} attempts`}` : baseSummary;
    const tokensLabel = formatCompactTokens(
      sa?.tokens !== undefined && sa.tokens > (w.tokensUsed ?? 0) ? sa.tokens : w.tokensUsed,
    );
    agentRows.push({
      id: `worker:${w.id}`,
      kind: "worker",
      name: w.name || w.slug,
      status: w.status,
      tone: isWaitingForParent && !active ? "attention" : toneForStatus(w.status, active),
      active,
      elapsedLabel: formatPopoverElapsed(elapsedMs),
      summary: isWaitingForParent ? `${withAttempts} · Wakes parent on done` : withAttempts,
      ...(tokensLabel ? { tokensLabel } : {}),
      target: { kind: "worker", workerId: w.id },
    });
  }

  // Ensure active registered worker waits always surface in the canonical pill even if
  // their BotWorkerRecord has not hydrated yet.
  const renderedWorkerIds = new Set(sortedWorkers.slice(0, 8).map((w) => w.id));
  for (const wait of activeWorkerWaits) {
    if (renderedWorkerIds.has(wait.workerId)) continue;
    renderedWorkerIds.add(wait.workerId);
    agentRows.push({
      id: `worker:${wait.workerId}`,
      kind: "worker",
      name: wait.workerName || wait.workerSlug,
      status: "waiting",
      tone: "attention",
      active: false,
      elapsedLabel: formatPopoverElapsed(Math.max(0, now - wait.createdAt)),
      summary: "Waiting · Wakes parent on done",
      target: { kind: "worker", workerId: wait.workerId },
    });
  }

  // Standalone chat sub-agents (regular Cortex Chat sessions without a BotWorkerRecord).
  let runningStandaloneSubAgents = 0;
  const standaloneSubAgents = subAgents.filter((sa) => !matchedSubAgentKeys.has(sa.key));
  for (const sa of standaloneSubAgents.slice(0, 8)) {
    const needsApproval = pendingSubAgentNames.has(sa.name);
    const active = !needsApproval && isLiveChildStatus(sa.status);
    if (active) runningStandaloneSubAgents += 1;
    const elapsedMs =
      sa.startedAt > 0
        ? Math.max(0, (active ? now : (sa.endedAt ?? now)) - sa.startedAt)
        : 0;
    const tokensLabel = formatCompactTokens(sa.tokens);
    const attempts = sa.attempts ?? 1;
    const baseSummary = liveStepSummaryForSubAgent(sa);
    const withAttempts =
      attempts > 1 ? `${baseSummary} · ${active ? `Attempt ${attempts}` : `${attempts} attempts`}` : baseSummary;
    agentRows.push({
      id: `subagent:${sa.key}`,
      kind: "subagent",
      name: sa.name,
      status: needsApproval ? "awaiting-approval" : sa.status,
      tone: needsApproval ? "attention" : toneForStatus(sa.status, active),
      active,
      elapsedLabel: formatPopoverElapsed(elapsedMs),
      summary: needsApproval ? "Paused — waiting on you" : withAttempts,
      ...(needsApproval ? { needsApproval: true } : {}),
      ...(tokensLabel ? { tokensLabel } : {}),
      target: { kind: "subagent", key: sa.key, name: sa.name },
    });
  }

  const reconciledRuns = input.autonomousRuns.map((r) =>
    resolveCanonicalAutonomousRun(r, canonicalRuns),
  );
  const activeRuns = reconciledRuns.filter(
    (r) => LIVE_STATUSES.has(r.status) || r.status === "awaiting-approval" || pendingRunIds.has(r.runId),
  );
  let liveAutonomousCount = 0;
  for (const run of activeRuns) {
    const needsApproval = run.status === "awaiting-approval" || pendingRunIds.has(run.runId);
    const active = !needsApproval && LIVE_STATUSES.has(run.status);
    if (active) liveAutonomousCount += 1;
    const tokensLabel = formatCompactTokens(run.tokensUsed);
    agentRows.push({
      id: `run:${run.runId}`,
      kind: "run",
      name: run.triggerLabel || "Autonomous run",
      status: needsApproval ? "awaiting-approval" : run.status,
      tone: needsApproval ? "attention" : toneForStatus(run.status),
      active,
      elapsedLabel: formatPopoverElapsed(run.durationMs ?? now - run.startedAt),
      summary: needsApproval
        ? "Paused — waiting on you"
        : run.summary && !isStaleInProgressSummary(run.summary)
          ? previewLabelForAgentMessage(run.summary)
          : isTerminalRunStatus(run.status)
            ? ""
            : "Working…",
      ...(needsApproval ? { needsApproval: true } : {}),
      ...(tokensLabel ? { tokensLabel } : {}),
      target: { kind: "run", run },
    });
  }

  let activeLegCount = 0;
  let firstBatchTarget: { batch: FleetDelegationBatch; legId: string | null } | null = null;
  for (const batch of input.delegationBatches) {
    const legs = batch.legs ?? [];
    for (const leg of legs) {
      if (LIVE_STATUSES.has(leg.status)) {
        activeLegCount += 1;
        if (!firstBatchTarget) {
          firstBatchTarget = { batch, legId: leg.legId };
        }
        agentRows.push({
          id: `leg:${batch.batchId}:${leg.legId}`,
          kind: "delegation",
          name: leg.childBotName || leg.childBotId || "Delegated leg",
          status: leg.status,
          tone: "running",
          active: true,
          elapsedLabel: formatPopoverElapsed(now - (leg.startedAt || batch.startedAt)),
          summary: leg.brief || leg.summary || "Delegated task running",
          target: { kind: "delegation", batch, legId: leg.legId },
        });
      }
    }
  }

  // Sort background processes: running first, then newest startedAt (cap to 8).
  const sortedProcesses = [...processes].sort((a, b) => {
    const aLive = a.status === "running" ? 0 : 1;
    const bLive = b.status === "running" ? 0 : 1;
    if (aLive !== bLive) return aLive - bLive;
    return b.startedAt - a.startedAt;
  });

  const processRows: FloatingProcessPopoverRow[] = sortedProcesses.slice(0, 8).map((p) => {
    const active = p.status === "running";
    const elapsedMs = active ? Math.max(0, now - p.startedAt) : p.durationMs;
    return {
      id: p.id,
      label: p.label || p.command || "Background process",
      command: p.command,
      status: p.status,
      tone: toneForStatus(p.status),
      active,
      elapsedLabel: formatPopoverElapsed(elapsedMs),
      ...(p.exitCode !== undefined ? { exitCode: p.exitCode } : {}),
      lastLine: p.lastLine,
      canStop: active && p.canStop,
    };
  });

  const runningWorkers = workers.filter(isWorkerLive).length;
  const runningAgentCount =
    runningWorkers + runningStandaloneSubAgents + liveAutonomousCount + activeLegCount;
  const pausedApprovalCount = agentRows.filter((r) => r.needsApproval === true).length;
  const runningProcessCount = processes.filter((p) => p.status === "running").length;
  const runningCount = runningAgentCount + runningProcessCount;
  const hasBothSections = agentRows.length > 0 && processRows.length > 0;
  const visible = agentRows.length > 0 || processRows.length > 0;

  if (!visible) {
    return {
      visible: false,
      count: 0,
      runningCount: 0,
      runningAgentCount: 0,
      runningProcessCount: 0,
      label: "",
      tone: "idle",
      target: null,
      rows: [],
      agentRows: [],
      processRows: [],
      hasBothSections: false,
    };
  }

  const totalRows = agentRows.length + processRows.length;
  const count = runningCount > 0 ? runningCount : totalRows;
  const label =
    pausedApprovalCount > 0 && runningCount === 0
      ? `${pausedApprovalCount} waiting on you`
      : runningCount > 0
        ? `${runningCount} running`
        : activeWorkerWaits.length > 0
          ? formatWaitingWorkersLabel(activeWorkerWaits)
          : hasBothSections
            ? `${totalRows} recent`
            : processRows.length > 0
              ? `${processRows.length} ${processRows.length === 1 ? "process" : "processes"}`
              : `${agentRows.length} ${agentRows.length === 1 ? "worker" : "workers"}`;
  const tone: PopoverStatusTone =
    pausedApprovalCount > 0 && runningCount === 0
      ? "attention"
      : runningCount > 0
        ? "running"
        : activeWorkerWaits.length > 0
          ? "attention"
          : "done";

  const target: FloatingRunningTarget | null =
    agentRows[0]?.target ??
    (activeRuns[0]
      ? { kind: "run", run: activeRuns[0] }
      : firstBatchTarget
        ? { kind: "delegation", batch: firstBatchTarget.batch, legId: firstBatchTarget.legId }
        : null);

  return {
    visible: true,
    count,
    runningCount,
    runningAgentCount,
    runningProcessCount,
    label,
    tone,
    target,
    rows: agentRows,
    agentRows,
    processRows,
    hasBothSections,
  };
}

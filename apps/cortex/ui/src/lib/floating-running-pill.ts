/**
 * Pure state helper for the Orca-style floating `N running ^` pill and worker
 * popover positioned above the chat composer.
 *
 * Combines active & recent subagent workers, live autonomous runs, and running
 * delegation legs into compact popover rows so clicking any worker jumps
 * straight into its drill-in chat and clicking a run/leg opens the Inspector.
 */
import type { StatusTone } from "@reactive-agents/ui-core";
import type { BotAutonomousRunCard } from "./bot-home-chat.js";
import { findWorkerForSubAgent, type BotWorkerRecord, type BotWorkerStatus } from "./bot-workers.js";
import { formatWaitingWorkersLabel, type ActiveWorkerWait } from "./bot-worker-wakeup.js";
import type { FleetDelegationBatch } from "./fleet-team.js";
import type { ChatSubAgent } from "./sub-agent-view.js";

export type FloatingRunningTarget =
  | { readonly kind: "worker"; readonly workerId: string }
  | { readonly kind: "run"; readonly run: BotAutonomousRunCard }
  | { readonly kind: "delegation"; readonly batch: FleetDelegationBatch; readonly legId: string | null };

export type PopoverStatusTone = StatusTone;

/** One row inside the floating worker/run popover above the composer. */
export interface FloatingWorkerPopoverRow {
  readonly id: string;
  readonly kind: "worker" | "run" | "delegation";
  readonly name: string;
  readonly status: BotWorkerStatus | string;
  readonly tone: PopoverStatusTone;
  readonly active: boolean;
  readonly elapsedLabel: string;
  readonly summary: string;
  readonly target: FloatingRunningTarget;
}

export interface FloatingRunningSummary {
  readonly visible: boolean;
  readonly count: number;
  readonly runningCount: number;
  readonly label: string;
  readonly target: FloatingRunningTarget | null;
  readonly rows: readonly FloatingWorkerPopoverRow[];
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

function toneForStatus(status: string): PopoverStatusTone {
  if (LIVE_STATUSES.has(status)) return "running";
  if (status === "completed" || status === "done") return "done";
  if (status === "failed" || status === "error") return "failed";
  if (status === "waiting") return "attention";
  if (status === "stopped") return "stopped";
  return "idle";
}

function liveStepSummaryForSubAgent(sa: ChatSubAgent | undefined, worker: BotWorkerRecord): string {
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
  if (worker.status === "running") return worker.model ? `Active · ${worker.model}` : "Running…";
  if (worker.status === "waiting") return "Waiting for input";
  if (worker.status === "completed") return "Completed · open chat";
  if (worker.status === "failed") return "Failed · inspect chat";
  if (worker.status === "stopped") return "Stopped";
  return worker.model ? `Idle · ${worker.model}` : "Idle";
}

/** Compute active & recent workers, autonomous runs, and delegation legs for the floating popover. */
export function floatingRunningSummary(input: {
  readonly autonomousRuns: readonly BotAutonomousRunCard[];
  readonly delegationBatches: readonly FleetDelegationBatch[];
  readonly workers?: readonly BotWorkerRecord[];
  readonly subAgents?: readonly ChatSubAgent[];
  readonly activeWorkerWaits?: readonly ActiveWorkerWait[];
  readonly now?: number;
}): FloatingRunningSummary {
  const now = input.now ?? Date.now();
  const workers = input.workers ?? [];
  const subAgents = input.subAgents ?? [];
  const activeWorkerWaits = input.activeWorkerWaits ?? [];
  const waitingWorkerIds = new Set(activeWorkerWaits.map((w) => w.workerId));
  const rows: FloatingWorkerPopoverRow[] = [];

  // Map subAgents to their persisted BotWorkerRecord so live tool steps appear on the worker row.
  const subAgentByWorkerId = new Map<string, ChatSubAgent>();
  for (const sa of subAgents) {
    const match = findWorkerForSubAgent(workers, sa);
    if (match) subAgentByWorkerId.set(match.id, sa);
  }

  // Sort workers: running/waiting first, then most recently active (cap recent list to 8).
  const sortedWorkers = [...workers].sort((a, b) => {
    const aLive = LIVE_STATUSES.has(a.status) ? 0 : a.status === "waiting" ? 1 : 2;
    const bLive = LIVE_STATUSES.has(b.status) ? 0 : b.status === "waiting" ? 1 : 2;
    if (aLive !== bLive) return aLive - bLive;
    return b.lastActiveAt - a.lastActiveAt;
  });

  for (const w of sortedWorkers.slice(0, 8)) {
    const sa = subAgentByWorkerId.get(w.id);
    const active = LIVE_STATUSES.has(w.status);
    const isWaitingForParent = waitingWorkerIds.has(w.id);
    const elapsedMs = active
      ? now - w.createdAt
      : Math.max(0, w.lastActiveAt - w.createdAt);
    const baseSummary = liveStepSummaryForSubAgent(sa, w);
    rows.push({
      id: `worker:${w.id}`,
      kind: "worker",
      name: w.name || w.slug,
      status: w.status,
      tone: isWaitingForParent && !active ? "attention" : toneForStatus(w.status),
      active,
      elapsedLabel: formatPopoverElapsed(elapsedMs),
      summary: isWaitingForParent ? `${baseSummary} · Wakes parent on done` : baseSummary,
      target: { kind: "worker", workerId: w.id },
    });
  }

  const activeRuns = input.autonomousRuns.filter((r) => LIVE_STATUSES.has(r.status));
  for (const run of activeRuns) {
    rows.push({
      id: `run:${run.runId}`,
      kind: "run",
      name: run.triggerLabel || "Autonomous run",
      status: run.status,
      tone: toneForStatus(run.status),
      active: true,
      elapsedLabel: formatPopoverElapsed(run.durationMs ?? now - run.startedAt),
      summary: run.summary || "Autonomous run in progress",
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
        rows.push({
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

  const runningWorkers = workers.filter((w) => LIVE_STATUSES.has(w.status)).length;
  const runningCount = runningWorkers + activeRuns.length + activeLegCount;
  const visible = rows.length > 0;
  if (!visible) {
    return { visible: false, count: 0, runningCount: 0, label: "", target: null, rows: [] };
  }

  const count = runningCount > 0 ? runningCount : rows.length;
  const label =
    runningCount > 0
      ? `${runningCount} running`
      : activeWorkerWaits.length > 0
        ? formatWaitingWorkersLabel(activeWorkerWaits)
        : `${rows.length} ${rows.length === 1 ? "worker" : "workers"}`;

  const target: FloatingRunningTarget | null = rows[0]?.target ?? (
    activeRuns[0]
      ? { kind: "run", run: activeRuns[0] }
      : firstBatchTarget
        ? { kind: "delegation", batch: firstBatchTarget.batch, legId: firstBatchTarget.legId }
        : null
  );

  return {
    visible: true,
    count,
    runningCount,
    label,
    target,
    rows,
  };
}

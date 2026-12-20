/**
 * Pure rollup helper mapping a `BotInboxProjection` onto per-agent
 * `AutonomicRunSummary` counters. Kept separate so `autonomics.ts` stays
 * compact and below the 800 LOC module ceiling.
 */
import type { BotInboxProjection } from "./bot-inbox.js";

/** Live `runs.db` rollup merged onto an Autonomic entry. */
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

export const EMPTY_AUTONOMIC_SUMMARY: AutonomicRunSummary = {
  workItemCount: 0,
  pendingGateCount: 0,
  pendingWaitCount: 0,
  activeCount: 0,
  needsYouCount: 0,
  lastStimulusAt: null,
  lastStimulusOutcome: null,
  lastUpdatedAt: null,
};

/** Aggregate `runs.db` WorkItems, DecisionGates, DurableWaits, and stimuli per agent. */
export function buildAutonomicRunSummaryMap(
  projection: BotInboxProjection,
): Map<string, AutonomicRunSummary> {
  const workItemAgentById = new Map<string, string>();
  const map = new Map<
    string,
    {
      workItemCount: number;
      pendingGateCount: number;
      pendingWaitCount: number;
      activeCount: number;
      needsYouCount: number;
      lastStimulusAt: number | null;
      lastStimulusOutcome: string | null;
      lastUpdatedAt: number | null;
    }
  >();

  const ensure = (agentId: string) => {
    let b = map.get(agentId);
    if (!b) {
      b = {
        workItemCount: 0,
        pendingGateCount: 0,
        pendingWaitCount: 0,
        activeCount: 0,
        needsYouCount: 0,
        lastStimulusAt: null,
        lastStimulusOutcome: null,
        lastUpdatedAt: null,
      };
      map.set(agentId, b);
    }
    return b;
  };

  for (const agentId of projection.summary.agents) ensure(agentId);

  for (const item of projection.workItems) {
    workItemAgentById.set(item.workItemId, item.agentId);
    const b = ensure(item.agentId);
    b.workItemCount += 1;
    if (item.status === "in_progress" || item.status === "planned") b.activeCount += 1;
    if (item.status === "needs_you") b.needsYouCount += 1;
    if (Number.isFinite(item.updatedAt)) {
      b.lastUpdatedAt = b.lastUpdatedAt === null ? item.updatedAt : Math.max(b.lastUpdatedAt, item.updatedAt);
    }
  }

  for (const gate of projection.decisionGates) {
    if (gate.status !== "pending") continue;
    const agentId = workItemAgentById.get(gate.workItemId);
    if (agentId) ensure(agentId).pendingGateCount += 1;
  }

  for (const wait of projection.waits) {
    if (wait.status !== "pending" || !wait.workItemId) continue;
    const agentId = workItemAgentById.get(wait.workItemId);
    if (agentId) ensure(agentId).pendingWaitCount += 1;
  }

  for (const stim of projection.stimuli) {
    const agentId =
      (stim.workItemId ? workItemAgentById.get(stim.workItemId) : undefined) ??
      (typeof stim.metadata?.agentId === "string" ? stim.metadata.agentId.trim() : undefined);
    if (!agentId) continue;
    const b = ensure(agentId);
    if (b.lastStimulusAt === null || stim.timestamp > b.lastStimulusAt) {
      b.lastStimulusAt = stim.timestamp;
      b.lastStimulusOutcome = stim.outcome;
    }
  }

  return map;
}

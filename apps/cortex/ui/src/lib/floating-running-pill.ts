/**
 * Pure state helper for the floating `N running ^` pill positioned above the
 * chat composer when 1+ autonomous runs or delegated legs are active.
 */
import type { BotAutonomousRunCard } from "./bot-home-chat.js";
import type { FleetDelegationBatch } from "./fleet-team.js";

export type FloatingRunningTarget =
  | { readonly kind: "run"; readonly run: BotAutonomousRunCard }
  | { readonly kind: "delegation"; readonly batch: FleetDelegationBatch; readonly legId: string | null };

export interface FloatingRunningSummary {
  readonly visible: boolean;
  readonly count: number;
  readonly label: string;
  readonly target: FloatingRunningTarget | null;
}

const LIVE_STATUSES = new Set(["running", "live"]);

/** Compute active autonomous runs + running delegation legs for the floating pill. */
export function floatingRunningSummary(input: {
  readonly autonomousRuns: readonly BotAutonomousRunCard[];
  readonly delegationBatches: readonly FleetDelegationBatch[];
}): FloatingRunningSummary {
  const activeRuns = input.autonomousRuns.filter((r) => LIVE_STATUSES.has(r.status));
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
      }
    }
  }

  const count = activeRuns.length + activeLegCount;
  if (count === 0) {
    return { visible: false, count: 0, label: "", target: null };
  }

  const target: FloatingRunningTarget | null = activeRuns[0]
    ? { kind: "run", run: activeRuns[0] }
    : firstBatchTarget
      ? { kind: "delegation", batch: firstBatchTarget.batch, legId: firstBatchTarget.legId }
      : null;

  return {
    visible: true,
    count,
    label: `${count} running`,
    target,
  };
}

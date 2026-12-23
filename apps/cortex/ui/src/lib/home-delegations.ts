/**
 * Pure helpers for the delegation dock above a Bot's Home Chat (`BotHomeDelegations.svelte`).
 */
import type { FleetDelegationBatch } from "./fleet-team.js";

/** How many delegation batches the dock shows at once. */
export const HOME_DELEGATION_LIMIT = 3;

/** Newest-first batches, capped at `limit`. Tolerates a missing list. */
export function recentDelegationBatches(
  batches: readonly FleetDelegationBatch[] | null | undefined,
  limit = HOME_DELEGATION_LIMIT,
): readonly FleetDelegationBatch[] {
  if (!batches || batches.length === 0) return [];
  return [...batches].sort((a, b) => b.startedAt - a.startedAt).slice(0, Math.max(1, limit));
}

/** Dock heading, e.g. `2 delegations` or `Delegations (latest 3 of 7)`. */
export function delegationDockLabel(shown: number, total: number): string {
  return total > shown ? `Delegations (latest ${shown} of ${total})` : shown === 1 ? "1 delegation" : `${shown} delegations`;
}

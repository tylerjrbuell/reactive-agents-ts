/**
 * Coordinates the single unified right-side Inspector drawer across routes so
 * `WorkbenchShell` never opens a competing drawer when `ChatTraceDrawerHost`
 * is mounted (e.g. inside `/chat` or `/autonomics` Bot Home Chat).
 */
import { writable } from "svelte/store";
import type { BotAutonomousRunCard } from "$lib/bot-home-chat.js";
import type { FleetDelegationBatch } from "$lib/fleet-team.js";

/** Focused Orchestrator delegation batch + selected node (`null` = Root Orchestrator). */
export interface InspectedDelegationState {
  readonly batch: FleetDelegationBatch;
  readonly selectedLegId: string | null;
}

/** Count of mounted `ChatTraceDrawerHost` instances (> 0 hides shell's duplicate right drawer). */
export const unifiedChatInspectorCount = writable<number>(0);

/** Currently focused autonomous run card inside the unified Inspector (optional). */
export const inspectedAutonomousRun = writable<BotAutonomousRunCard | null>(null);

/** Currently focused Orchestrator delegation tree inside the unified Inspector (optional). */
export const inspectedDelegation = writable<InspectedDelegationState | null>(null);

/**
 * Coordinates the single unified right-side Inspector drawer across routes so
 * `WorkbenchShell` never opens a competing drawer when `ChatTraceDrawerHost`
 * is mounted (e.g. inside `/chat` or `/autonomics` Bot Home Chat).
 */
import { writable } from "svelte/store";
import type { AutonomicEntry } from "$lib/autonomics.js";
import type { BotAutonomousRunCard } from "$lib/bot-home-chat.js";
import type {
  BotInboxDecisionGate,
  BotInboxWait,
  BotInboxWorkItem,
} from "$lib/bot-inbox.js";
import type { FleetDelegationBatch } from "$lib/fleet-team.js";
import type { TriggerFiringRecord, TriggerRecord } from "$lib/triggers.js";

/** Focused Orchestrator delegation batch + selected node (`null` = Root Orchestrator). */
export interface InspectedDelegationState {
  readonly batch: FleetDelegationBatch;
  readonly selectedLegId: string | null;
}

/** Top-level tabs inside the 3rd right pane when viewing a Bot Workspace on `/autonomics`. */
export type BotRightPaneTab = "home" | "settings" | "triggers" | "team" | "inspector";

/** Active Bot Workspace context surfaced in the single unified 3rd right pane. */
export interface BotInspectorContext {
  readonly botId: string;
  readonly botName: string;
  readonly entry: AutonomicEntry;
  readonly allEntries: readonly AutonomicEntry[];
  readonly autonomousRuns: readonly BotAutonomousRunCard[];
  readonly delegationBatches: readonly FleetDelegationBatch[];
  readonly pendingGates: readonly BotInboxDecisionGate[];
  readonly pendingWaits: readonly BotInboxWait[];
  readonly workItems: readonly BotInboxWorkItem[];
  readonly triggers: readonly TriggerRecord[];
  readonly firings: readonly TriggerFiringRecord[];
  readonly triggersBusyById: Readonly<Record<string, boolean>>;
  readonly autonomicNames: Readonly<Record<string, string>>;
  readonly workItemVersions: Readonly<Record<string, number>>;
  readonly busy: boolean;
  readonly onNotice: (notice: { tone: "ok" | "bad"; text: string }) => void;
  readonly onDelete: () => void;
  readonly onTogglePause?: () => void;
  readonly onRunNow?: () => void;
  readonly onOpenWorker?: (workerId: string) => void;
}

/** Count of mounted `ChatTraceDrawerHost` instances (> 0 hides shell's duplicate right drawer). */
export const unifiedChatInspectorCount = writable<number>(0);

/** Active Bot Workspace context for `/autonomics?agentId=<id>` (null outside a Bot). */
export const botWorkspaceInspectorContext = writable<BotInspectorContext | null>(null);

/** One-shot tab request for the 3rd right pane (e.g. from URL `?tab=triggers` or quick jump). */
export const requestedBotRightTab = writable<BotRightPaneTab | null>(null);

/** Currently focused autonomous run card inside the unified Inspector (optional). */
export const inspectedAutonomousRun = writable<BotAutonomousRunCard | null>(null);

/** Currently focused Orchestrator delegation tree inside the unified Inspector (optional). */
export const inspectedDelegation = writable<InspectedDelegationState | null>(null);

/**
 * Pure domain helpers for the 2-entity Autonomics (WHO) + Reflexes (WHEN + WHAT)
 * Studio UX: Starter Archetypes, Stimulus mode mapping, Live Reflex Arc Strip,
 * Edit-in-chat prompt generation, and glass-box telemetry formatters.
 */
import { writable } from "svelte/store";
import { describeCron, type AutonomicPosture } from "./autonomics.js";
import type { BotRole } from "./fleet-team.js";
import type { InboxBadgeTone } from "./bot-inbox.js";
import type { TriggerBuilderDraft } from "./trigger-builder-draft.js";
import type {
  ReflexDeliveryTarget,
  ReflexRunContext,
  TriggerKind,
  TriggerOutcome,
} from "./triggers.js";

/** Starter archetype chip for the 2-column New/Edit Autonomic modal. */
export interface AutonomicArchetype {
  readonly id: "researcher" | "monitor" | "engineer" | "orchestrator";
  readonly label: string;
  readonly purpose: string;
  readonly soul: string;
  readonly posture: AutonomicPosture;
  readonly role: BotRole;
}

export const AUTONOMIC_ARCHETYPES: readonly AutonomicArchetype[] = [
  {
    id: "researcher",
    label: "Researcher",
    purpose: "Synthesizes sources, tracks developments, and surfaces concise briefs",
    soul: "You are a disciplined research analyst. Verify claims against primary sources, separate observations from hypotheses, and keep summaries scannable with citations.",
    posture: "read-only",
    role: "specialist",
  },
  {
    id: "monitor",
    label: "Monitor",
    purpose: "Watches signals and escalates anomalies without noisy false alarms",
    soul: "You are a calm operational monitor. Stay silent when systems are healthy, investigate root causes before alerting, and include concrete next actions in every alert.",
    posture: "read-only",
    role: "specialist",
  },
  {
    id: "engineer",
    label: "Engineer",
    purpose: "Audits code, triages issues, and prepares verified technical fixes",
    soul: "You are a senior software engineer. Read before proposing edits, isolate root causes with minimal diffs, and ask for approval before mutating external state.",
    posture: "auto",
    role: "specialist",
  },
  {
    id: "orchestrator",
    label: "Orchestrator",
    purpose: "Coordinates specialized workers, tracks waits, and synthesizes outcomes",
    soul: "You are a mission orchestrator. Decompose multi-step goals into bounded worker tasks, enforce budget and posture limits, and report clear progress to the owner.",
    posture: "auto",
    role: "orchestrator",
  },
] as const;

export interface AutonomicIdentityDraft {
  readonly description: string;
  readonly systemPrompt: string;
  readonly posture: AutonomicPosture;
  readonly role?: BotRole;
}

/**
 * Apply a Starter Archetype chip to the Autonomic modal draft without
 * clobbering user-edited SOUL text or purpose.
 */
export function applyArchetypeToDraft(
  current: AutonomicIdentityDraft,
  archetype: AutonomicArchetype,
  flags: { readonly soulEditedByUser: boolean; readonly purposeEditedByUser: boolean },
): AutonomicIdentityDraft {
  const preserveSoul = flags.soulEditedByUser && current.systemPrompt.trim().length > 0;
  const preservePurpose = flags.purposeEditedByUser && current.description.trim().length > 0;
  return {
    description: preservePurpose ? current.description : archetype.purpose,
    systemPrompt: preserveSoul ? current.systemPrompt : archetype.soul,
    posture: archetype.posture,
    role: archetype.role,
  };
}

/** High-level Stimulus Studio modes in the 2-column Reflex modal. */
export type ReflexStimulusMode =
  | "schedule"
  | "connector"
  | "event"
  | "webhook"
  | "local-watch"
  | "manual";

export interface ReflexStimulusModeOption {
  readonly id: ReflexStimulusMode;
  readonly label: string;
  readonly defaultKind: TriggerKind;
}

export const REFLEX_STIMULUS_MODES: readonly ReflexStimulusModeOption[] = [
  { id: "schedule", label: "Schedule", defaultKind: "schedule" },
  { id: "connector", label: "Connector watch", defaultKind: "mcp_poll" },
  { id: "event", label: "Event / Threshold", defaultKind: "event" },
  { id: "webhook", label: "Webhook", defaultKind: "webhook" },
  { id: "local-watch", label: "File watch", defaultKind: "local_watch" },
  { id: "manual", label: "Manual", defaultKind: "manual" },
] as const;

export function stimulusModeForKind(kind: TriggerKind): ReflexStimulusMode {
  switch (kind) {
    case "schedule":
      return "schedule";
    case "mcp_poll":
    case "delta_poll":
    case "socket":
      return "connector";
    case "event":
    case "condition":
      return "event";
    case "webhook":
      return "webhook";
    case "local_watch":
      return "local-watch";
    case "manual":
      return "manual";
  }
}

export function defaultKindForStimulusMode(mode: ReflexStimulusMode): TriggerKind {
  return REFLEX_STIMULUS_MODES.find((m) => m.id === mode)?.defaultKind ?? "schedule";
}

export const REFLEX_RUN_CONTEXT_OPTIONS: readonly { readonly value: ReflexRunContext; readonly label: string }[] = [
  { value: "new-thread", label: "New thread each run" },
  { value: "home-chat", label: "Autonomic's Home Chat" },
  { value: "reuse-thread", label: "Reuse dedicated thread" },
] as const;

export const REFLEX_DELIVERY_OPTIONS: readonly { readonly value: ReflexDeliveryTarget; readonly label: string }[] = [
  { value: "home-chat", label: "Home Chat" },
  { value: "inbox", label: "Inbox only" },
  { value: "silent-unless-alert", label: "Silent unless alert" },
] as const;

/** Live 4-node Reflex Arc Strip model rendered at top of the right rail. */
export interface ReflexArcSummary {
  readonly stimulus: string;
  readonly gate: string;
  readonly autonomic: string;
  readonly delivery: string;
}

export function buildReflexArcSummary(
  draft: TriggerBuilderDraft,
  autonomicName: string,
): ReflexArcSummary {
  let stimulus = "Manual";
  if (draft.kind === "schedule") {
    stimulus = draft.customCron.trim() ? describeCron(draft.customCron.trim()) : "Schedule";
  } else if (draft.kind === "mcp_poll") {
    stimulus = draft.mcpServerName.trim() || draft.mcpToolName.trim() || "Connector watch";
  } else if (draft.kind === "event") {
    stimulus = draft.eventName.trim() ? `On ${draft.eventName.trim()}` : "Event";
  } else if (draft.kind === "condition") {
    stimulus = `${draft.conditionMetric} ≥ ${draft.conditionThreshold || "0"}`;
  } else if (draft.kind === "webhook") {
    stimulus = "Webhook";
  } else if (draft.kind === "local_watch") {
    stimulus = draft.watchGlob.trim() ? `Watch ${draft.watchGlob.trim()}` : "File watch";
  } else if (draft.kind === "delta_poll") {
    stimulus = "Delta poll";
  } else if (draft.kind === "socket") {
    stimulus = "Live socket";
  }

  const gateParts: string[] = [];
  if (draft.precheckEnabled) gateParts.push("0-tok gate");
  else gateParts.push("Direct");
  const condCount = draft.conditions.filter((c) => c.field.trim().length > 0).length;
  if (condCount > 0) gateParts.push(`${condCount} ${condCount === 1 ? "rule" : "rules"}`);
  else if (draft.coalesceWindowMs.trim() && Number(draft.coalesceWindowMs) > 0) {
    gateParts.push(`${Math.round(Number(draft.coalesceWindowMs) / 1000)}s coalesce`);
  }

  const deliveryLabel =
    draft.deliveryTarget === "inbox"
      ? "Inbox only"
      : draft.deliveryTarget === "silent-unless-alert"
        ? "Silent unless alert"
        : "Home Chat";
  const delivery = draft.letAutonomicReact ? `${deliveryLabel} · reacts` : deliveryLabel;

  return {
    stimulus,
    gate: gateParts.join(" · "),
    autonomic: autonomicName.trim() || "Target autonomic",
    delivery,
  };
}

/**
 * Build a structured Home Chat prompt for the `Edit in chat` parity action
 * so users can refine any Reflex conversationally with the shared chat tools.
 */
export function buildEditReflexInChatPrompt(params: {
  readonly title: string;
  readonly kind: TriggerKind;
  readonly prompt: string;
  readonly spec: string;
  readonly reflexId?: string;
}): string {
  const title = params.title.trim() || "this reflex";
  const idPart = params.reflexId ? ` (id: ${params.reflexId})` : "";
  const lines = [
    `Help me edit the Reflex "${title}"${idPart}.`,
    `- Stimulus: ${params.kind}${params.spec ? ` (${params.spec})` : ""}`,
  ];
  if (params.prompt.trim()) {
    lines.push(`- Current job prompt: ${params.prompt.trim()}`);
  }
  lines.push("Let's refine the stimulus, 0-token gate, or instructions and update it with upsert_trigger.");
  return lines.join("\n");
}

/** Format `nextRunAt` ms timestamp as a compact human-readable countdown. */
export function formatNextRunAt(
  nextRunAt: number | null | undefined,
  enabled: boolean,
  kind: TriggerKind,
  nowMs = Date.now(),
): string {
  if (!enabled) return "Paused";
  if (typeof nextRunAt === "number" && Number.isFinite(nextRunAt)) {
    const diffSec = Math.max(1, Math.round((nextRunAt - nowMs) / 1000));
    if (diffSec < 60) return `in ${diffSec}s`;
    const mins = Math.round(diffSec / 60);
    if (mins < 60) return `in ${mins}m`;
    const hrs = Math.round(mins / 60);
    if (hrs < 48) return `in ${hrs}h`;
    const days = Math.round(hrs / 24);
    return `in ${days}d`;
  }
  if (kind === "mcp_poll" || kind === "delta_poll") return "Watching";
  if (kind === "webhook") return "On webhook";
  if (kind === "local_watch") return "On file change";
  if (kind === "event" || kind === "condition") return "On stimulus";
  return "Manual";
}

/** Format last verdict outcome label + badge tone. */
export function formatLastVerdict(
  verdict: TriggerOutcome | null | undefined,
): { readonly label: string; readonly tone: InboxBadgeTone } {
  switch (verdict) {
    case "matched":
      return { label: "Fired", tone: "ok" };
    case "suppressed":
      return { label: "Suppressed", tone: "warn" };
    case "cooldown":
      return { label: "Cooldown", tone: "warn" };
    case "deduped":
      return { label: "Deduped", tone: "warn" };
    case "rate_limited":
      return { label: "Rate limited", tone: "warn" };
    case "quiet_hours":
      return { label: "Quiet hours", tone: "io" };
    case "disabled":
      return { label: "Paused", tone: "io" };
    default:
      return { label: "Not fired yet", tone: "io" };
  }
}

/** Format last run cost in USD for Reflex glass-box telemetry. */
export function formatReflexCost(costUsd: number | null | undefined): string {
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd)) return "—";
  if (costUsd === 0) return "$0.00";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(3)}`;
}

/** Format cumulative spend & token telemetry for a Reflex card. */
export function formatReflexSpendSummary(input: {
  readonly totalCostUsd?: number | undefined;
  readonly totalTokensUsed?: number | undefined;
  readonly spend24hUsd?: number | undefined;
  readonly lastCostUsd?: number | null | undefined;
}): string | null {
  const totalCost = input.totalCostUsd ?? 0;
  const totalTokens = input.totalTokensUsed ?? 0;
  const spend24h = input.spend24hUsd ?? 0;
  if (totalTokens > 0 || totalCost > 0) {
    const tokLabel =
      totalTokens >= 1000 ? `${(totalTokens / 1000).toFixed(1)}k tok` : `${totalTokens} tok`;
    const costLabel = formatReflexCost(totalCost);
    return spend24h > 0 && spend24h < totalCost
      ? `${costLabel} (${formatReflexCost(spend24h)} 24h) · ${tokLabel}`
      : `${costLabel} · ${tokLabel}`;
  }
  if (typeof input.lastCostUsd === "number" && Number.isFinite(input.lastCostUsd)) {
    return formatReflexCost(input.lastCostUsd);
  }
  return null;
}

/** Format a firing's run duration in ms as compact human text. */
export function formatFiringDuration(durationMs: number | null | undefined): string | null {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return null;
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const sec = durationMs / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${mins}m ${remSec}s`;
}

/** Pending Home Chat draft handoff used by `Edit in chat` on a Reflex. */
export const pendingReflexChatDraft = writable<{
  readonly autonomicId: string;
  readonly prompt: string;
} | null>(null);

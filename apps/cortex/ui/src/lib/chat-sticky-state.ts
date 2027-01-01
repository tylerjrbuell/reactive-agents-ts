import type { SessionCacheTelemetryWire, SessionSnapshotWire } from "./stores/chat-types.js";
import { previewLabelForAgentMessage } from "./agent-message-envelope.js";

/** Category of a sticky session-state chip rendered above the chat composer. */
export type StickyStateChipKind =
  | "paused-goal"
  | "skills"
  | "mcp"
  | "grants"
  | "children"
  | "cache";

/** Visual tone mapped onto Bench `--cortex-*` semantic tokens. */
export type StickyStateChipTone = "neutral" | "accent" | "io" | "warning" | "ok";

/** Compact chip descriptor for sticky session state and prompt-cache telemetry. */
export interface StickyStateChip {
  readonly id: string;
  readonly kind: StickyStateChipKind;
  readonly label: string;
  /** Optional machine value (count / percent) rendered in JetBrains Mono. */
  readonly value?: string;
  readonly title: string;
  readonly tone: StickyStateChipTone;
}

const PAUSED_REASON_LABELS: Readonly<Record<string, string>> = {
  stop_requested: "stopped",
  max_iterations: "iteration limit",
  pending_decision_gate: "awaiting decision",
  paused: "paused",
  loop_stop: "loop stopped",
};

function truncateText(text: string, maxChars: number): string {
  const clean = text.trim().replace(/\s+/g, " ");
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** Optional run/approval context used to suppress stale paused-goal chips after resolution. */
export interface StickyStateChipsOptions {
  readonly nowMs?: number;
  /**
   * Active chat session ID. When provided and `snapshot.sessionId` differs, the snapshot
   * is treated as stale/foreign and suppressed so MCP or skill badges never bleed across chats.
   */
  readonly sessionId?: string;
  /**
   * Whether the session currently has any unresolved pending approvals.
   * When explicitly `false`, approval-waiting paused goals (`pending_decision_gate`, `paused`)
   * are treated as resolved and hidden so a stale `Paused:` chip never lingers.
   */
  readonly hasPendingApprovals?: boolean;
  /**
   * Current run lifecycle state for the session. When `"completed"`, any stale paused goal
   * is suppressed; when terminal/idle (`"failed" | "stopped" | "idle"`) with no pending
   * approvals, approval-waiting paused goals are suppressed.
   */
  readonly runStatus?: "running" | "paused" | "completed" | "failed" | "stopped" | "idle";
}

const APPROVAL_WAIT_REASONS: ReadonlySet<string> = new Set([
  "pending_decision_gate",
  "paused",
]);

function isStalePausedGoal(
  reason: string,
  opts: StickyStateChipsOptions | undefined,
): boolean {
  if (!opts) return false;
  if (opts.runStatus === "completed") return true;
  if (!APPROVAL_WAIT_REASONS.has(reason)) return false;
  if (opts.hasPendingApprovals === false) return true;
  if (
    (opts.runStatus === "failed" || opts.runStatus === "stopped" || opts.runStatus === "idle") &&
    opts.hasPendingApprovals !== true
  ) {
    return true;
  }
  return false;
}

/**
 * Derive compact sticky session-state chips from `sessionSnapshot` and
 * `cacheTelemetry`. Returns `[]` when a session has no active sticky state or
 * cache activity so fresh chats stay uncluttered.
 */
export function stickyStateChips(
  snapshot: SessionSnapshotWire | null | undefined,
  telemetry: SessionCacheTelemetryWire | null | undefined,
  opts?: StickyStateChipsOptions,
): readonly StickyStateChip[] {
  const chips: StickyStateChip[] = [];
  const nowMs = opts?.nowMs ?? Date.now();
  const scopedSnapshot =
    opts?.sessionId && snapshot?.sessionId && snapshot.sessionId !== opts.sessionId
      ? undefined
      : snapshot;

  if (scopedSnapshot?.suspendedGoal && !isStalePausedGoal(scopedSnapshot.suspendedGoal.reason, opts)) {
    const sg = scopedSnapshot.suspendedGoal;
    const reasonLabel = PAUSED_REASON_LABELS[sg.reason] ?? sg.reason;
    const shortGoal = truncateText(previewLabelForAgentMessage(sg.goal), 38);
    const titleParts = [`Paused goal (${reasonLabel}): ${previewLabelForAgentMessage(sg.goal)}`];
    if (sg.pendingSummary?.trim()) titleParts.push(sg.pendingSummary.trim());
    titleParts.push('Send "continue" to resume.');
    chips.push({
      id: "paused-goal",
      kind: "paused-goal",
      label: `Paused: ${shortGoal}`,
      title: titleParts.join(" · "),
      tone: "warning",
    });
  }

  const skills = scopedSnapshot?.activatedSkills ?? [];
  if (skills.length > 0) {
    const names = skills.map((s) => s.name);
    chips.push({
      id: "skills",
      kind: "skills",
      label: skills.length === 1 ? `Skill: ${truncateText(names[0]!, 24)}` : "Skills",
      ...(skills.length > 1 ? { value: String(skills.length) } : {}),
      title: `Activated skills (${skills.length}): ${names.join(", ")}`,
      tone: "accent",
    });
  }

  const seenServerIds = new Set<string>();
  const servers = (scopedSnapshot?.hydratedMcpServers ?? []).filter((m) => {
    if (typeof m.toolCount === "number" && m.toolCount <= 0) return false;
    if (seenServerIds.has(m.serverId)) return false;
    seenServerIds.add(m.serverId);
    return true;
  });
  if (servers.length > 0) {
    const labels = servers.map((m) => m.serverName?.trim() || m.serverId);
    const totalTools = servers.reduce((sum, m) => sum + (m.toolCount ?? 0), 0);
    const suffix = totalTools > 0 ? ` · ${totalTools} tool${totalTools === 1 ? "" : "s"}` : "";
    chips.push({
      id: "mcp",
      kind: "mcp",
      label: servers.length === 1 ? `MCP: ${truncateText(labels[0]!, 22)}` : "MCP hydrated",
      ...(servers.length > 1 ? { value: String(servers.length) } : {}),
      title: `Hydrated MCP servers (${servers.length}): ${labels.join(", ")}${suffix}`,
      tone: "io",
    });
  }

  const activeGrants = (scopedSnapshot?.activeGrants ?? []).filter((g) => {
    if (typeof g.expiresAt === "number" && g.expiresAt <= nowMs) return false;
    if (typeof g.remainingCalls === "number" && g.remainingCalls <= 0) return false;
    return true;
  });
  if (activeGrants.length > 0) {
    const names = activeGrants.map((g) => g.target?.trim() || g.scope?.trim() || g.grantId);
    chips.push({
      id: "grants",
      kind: "grants",
      label: activeGrants.length === 1 ? `Grant: ${truncateText(names[0]!, 24)}` : "Grants",
      ...(activeGrants.length > 1 ? { value: String(activeGrants.length) } : {}),
      title: `Active trust grants (${activeGrants.length}): ${names.join(", ")}`,
      tone: "neutral",
    });
  }

  const liveChildren = (scopedSnapshot?.activeChildren ?? []).filter(
    (c) => c.status === "running" || c.status === "paused",
  );
  if (liveChildren.length > 0) {
    const names = liveChildren.map((c) => c.role?.trim() || c.runId);
    chips.push({
      id: "children",
      kind: "children",
      label: liveChildren.length === 1 ? `Sub-agent: ${truncateText(names[0]!, 22)}` : "Sub-agents",
      ...(liveChildren.length > 1 ? { value: String(liveChildren.length) } : {}),
      title: `Active child runs (${liveChildren.length}): ${names.join(", ")}`,
      tone: "accent",
    });
  }

  if (
    telemetry &&
    telemetry.totalTurns > 0 &&
    (telemetry.totalCacheReadTokens > 0 || telemetry.totalCacheCreationTokens > 0)
  ) {
    const clampedRate = Math.max(0, Math.min(1, telemetry.hitRate));
    const pct = Math.round(clampedRate * 100);
    chips.push({
      id: "cache",
      kind: "cache",
      label: "Cache",
      value: `${pct}%`,
      title: `Prompt cache hit rate: ${pct}% (${telemetry.turnsWithCacheHit}/${telemetry.totalTurns} turns · ${formatCompactCount(telemetry.totalCacheReadTokens)} read · ${formatCompactCount(telemetry.totalCacheCreationTokens)} created)`,
      tone: pct > 0 ? "ok" : "neutral",
    });
  }

  return chips;
}

/**
 * Pure view-model helpers and thin fetchers for the grouped Bot Settings suite
 * (`components/autonomics/BotSettingsPanel.svelte`).
 *
 * Reuses existing single shared backend resources:
 * - `/api/autonomics/:id` (`autonomicsStore`)
 * - `/api/memory/:agentId` (`fetchMemory`, `deleteMemoryEntry` in `lib/memory-studio.ts`)
 * - `/api/agent-skills/:agentId` (`fetchAgentSkills` in `lib/agent-skills.ts`)
 * - `/api/mcp-servers` (existing MCP server registry)
 * - `/api/budgets` (existing budget evaluator & gate)
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import type { AgentSkillsListing } from "./agent-skills.js";
import {
  policySummaryToPosture,
  type AutonomicEntry,
  type AutonomicNotificationsConfig,
} from "./autonomics.js";
import type { MemoryListing } from "./memory-studio.js";

/** Default max reasoning iterations when not explicitly set on an autonomic. */
export const DEFAULT_AUTONOMIC_MAX_ITERATIONS = 25;

/** Minimal MCP server row returned by `GET /api/mcp-servers`. */
export interface BotMcpServerSummary {
  readonly serverId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly lastStatus: "ok" | "error" | null;
  readonly tools: ReadonlyArray<{ readonly toolName: string; readonly description?: string }>;
}

/** Minimal budget row returned by `GET /api/budgets`. */
export interface BotBudgetSummary {
  readonly id: string;
  readonly scope: string;
  readonly scopeId?: string | null;
  readonly period: string;
  readonly limitUsd: number;
  readonly enabled: boolean;
  readonly label: string;
  readonly status?: {
    readonly spentUsd: number;
    readonly pct: number;
    readonly state: string;
  };
}

/** Validate a user-entered `maxIterations` string (integer 1..200). */
export function validateMaxIterationsInput(
  raw: string,
): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: "Enter a whole number between 1 and 200." };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
    return { ok: false, error: "Max iterations must be between 1 and 200." };
  }
  return { ok: true, value: parsed };
}

/** Concise provider + model summary for the Agent row. */
export function formatAgentModelSummary(
  entry: Pick<AutonomicEntry, "provider" | "model">,
): string {
  const provider = entry.provider?.trim();
  const model = entry.model?.trim();
  if (provider && model) return `${provider} / ${model}`;
  if (provider) return `${provider} · default model`;
  if (model) return model;
  return "Default provider";
}

/** Concise approval-policy summary for the Permissions group. */
export function formatApprovalSummary(
  entry: Pick<AutonomicEntry, "toolPosture" | "policySummary" | "askBeforeRiskyTools">,
): string {
  const posture = entry.toolPosture ?? policySummaryToPosture(entry.policySummary);
  if (posture === "read-only") return "Mutating tools blocked";
  if (entry.askBeforeRiskyTools === false) return "Approvals off";
  return "Gate risky tools (headless block)";
}

/** Concise spend/budget cap summary combining per-run caps and active `/api/budgets` rows. */
export function formatBudgetSummary(
  entry: Pick<AutonomicEntry, "id" | "budget">,
  budgets: readonly BotBudgetSummary[],
): string {
  const parts: string[] = [];
  if (entry.budget?.costLimit !== undefined) {
    parts.push(`$${entry.budget.costLimit.toFixed(2)}/run`);
  }
  if (entry.budget?.tokenLimit !== undefined) {
    parts.push(`${entry.budget.tokenLimit.toLocaleString("en-US")} tok`);
  }
  const activeAgentBudget = budgets.find(
    (b) => b.enabled && b.scope === "agent" && b.scopeId === entry.id,
  );
  const activeGlobalBudget = budgets.find((b) => b.enabled && b.scope === "global");
  const budget = activeAgentBudget ?? activeGlobalBudget;
  if (budget) {
    const spent = budget.status ? `$${budget.status.spentUsd.toFixed(2)} / ` : "";
    const scopePrefix = budget.scope === "global" ? "Global " : "";
    parts.push(`${scopePrefix}${spent}$${budget.limitUsd.toFixed(2)} ${budget.period}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "No spend cap";
}

/** Single-line preview of an autonomic's Soul (system instructions). */
export function formatSoulPreview(systemPrompt: string | null): string {
  const clean = (systemPrompt ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "No instructions configured";
  if (clean.length <= 76) return clean;
  return `${clean.slice(0, 75).trimEnd()}…`;
}

/** Truthful memory counts for the Soul & Memory group. */
export function summarizeBotMemory(listing: MemoryListing | null): {
  readonly total: number;
  readonly semanticCount: number;
  readonly proceduralCount: number;
  readonly episodicCount: number;
  readonly label: string;
} {
  if (!listing || !listing.available) {
    return { total: 0, semanticCount: 0, proceduralCount: 0, episodicCount: 0, label: "No memory yet" };
  }
  const semanticCount = listing.semantic.length;
  const proceduralCount = listing.procedural.length;
  const episodicCount = listing.episodic.length;
  const total = semanticCount + proceduralCount + episodicCount;
  if (total === 0) {
    return { total: 0, semanticCount: 0, proceduralCount: 0, episodicCount: 0, label: "No memory yet" };
  }
  const parts: string[] = [];
  if (semanticCount > 0) parts.push(`${semanticCount} ${semanticCount === 1 ? "fact" : "facts"}`);
  if (proceduralCount > 0) parts.push(`${proceduralCount} ${proceduralCount === 1 ? "workflow" : "workflows"}`);
  if (episodicCount > 0 && parts.length === 0) {
    parts.push(`${episodicCount} ${episodicCount === 1 ? "log entry" : "log entries"}`);
  }
  return { total, semanticCount, proceduralCount, episodicCount, label: parts.join(" · ") };
}

/** Truthful MCP connector counts from `GET /api/mcp-servers` merged with per-bot bindings. */
export function summarizeBotConnectors(
  servers: readonly BotMcpServerSummary[],
  boundServerIds?: readonly string[],
): {
  readonly enabledCount: number;
  readonly connectedCount: number;
  readonly boundCount?: number;
  readonly totalCount: number;
  readonly toolCount: number;
  readonly label: string;
} {
  const totalCount = servers.length;
  const enabled = servers.filter((s) => s.enabled !== false);
  const connected = enabled.filter((s) => s.lastStatus === "ok");
  const serverIdSet = new Set(servers.map((s) => s.serverId));
  const boundCount = boundServerIds !== undefined
    ? boundServerIds.filter((id) => serverIdSet.has(id)).length
    : undefined;
  const toolCount = enabled.reduce((acc, s) => acc + s.tools.length, 0);
  if (totalCount === 0) {
    return {
      enabledCount: 0,
      connectedCount: 0,
      ...(boundCount !== undefined ? { boundCount } : {}),
      totalCount: 0,
      toolCount: 0,
      label: "None configured",
    };
  }
  if (boundCount !== undefined && boundCount > 0) {
    return {
      enabledCount: enabled.length,
      connectedCount: connected.length,
      boundCount,
      totalCount,
      toolCount,
      label: `${boundCount} bound · ${enabled.length} enabled`,
    };
  }
  if (enabled.length === 0) {
    return {
      enabledCount: 0,
      connectedCount: 0,
      ...(boundCount !== undefined ? { boundCount } : {}),
      totalCount,
      toolCount: 0,
      label: `0 enabled · ${totalCount} off`,
    };
  }
  return {
    enabledCount: enabled.length,
    connectedCount: connected.length,
    ...(boundCount !== undefined ? { boundCount } : {}),
    totalCount,
    toolCount,
    label: `${connected.length} connected · ${enabled.length} enabled`,
  };
}

/** Compact summary of tool posture rules for the Access group. */
export function summarizeBotTools(
  entry: Pick<AutonomicEntry, "policySummary" | "toolPosture">,
): {
  readonly allowCount: number;
  readonly denyCount: number;
  readonly approvalCount: number;
  readonly label: string;
} {
  const summary = entry.policySummary;
  const posture = entry.toolPosture ?? policySummaryToPosture(summary);
  const allowCount = summary?.allowedTools.length ?? 0;
  const denyCount = summary?.deniedTools.length ?? 0;
  const approvalCount = summary?.requireApprovalTools.length ?? 0;
  const parts: string[] = [];
  if (allowCount > 0) parts.push(`${allowCount} allow`);
  if (denyCount > 0) parts.push(`${denyCount} deny`);
  if (approvalCount > 0) parts.push(`${approvalCount} approval`);
  if (parts.length > 0) return { allowCount, denyCount, approvalCount, label: parts.join(" · ") };
  if (posture === "auto") return { allowCount, denyCount, approvalCount, label: "All safe tools (discover)" };
  if (posture === "answer-for-me") return { allowCount, denyCount, approvalCount, label: "Auto + System-1 judge" };
  if (posture === "edits-only") return { allowCount, denyCount, approvalCount, label: "Reads + workspace edits" };
  if (posture === "require-approval") return { allowCount, denyCount, approvalCount, label: "Ask before writes" };
  if (posture === "read-only") return { allowCount, denyCount, approvalCount, label: "Read-only tools" };
  return { allowCount, denyCount, approvalCount, label: "Explicit rules" };
}

/** Truthful living-skills summary from `GET /api/agent-skills/:agentId`. */
export function summarizeBotSkills(listing: AgentSkillsListing | null): {
  readonly total: number;
  readonly lockedCount: number;
  readonly autoCount: number;
  readonly suggestCount: number;
  readonly label: string;
} {
  const skills = listing?.skills ?? [];
  const total = skills.length;
  if (total === 0) {
    return { total: 0, lockedCount: 0, autoCount: 0, suggestCount: 0, label: "No skills yet" };
  }
  const lockedCount = skills.filter((s) => s.evolutionMode === "locked").length;
  const autoCount = skills.filter((s) => s.evolutionMode === "auto").length;
  const suggestCount = skills.filter((s) => s.evolutionMode === "suggest").length;
  const base = `${total} ${total === 1 ? "skill" : "skills"}`;
  const detail =
    lockedCount > 0
      ? `${lockedCount} locked`
      : autoCount > 0
        ? `${autoCount} evolving`
        : suggestCount > 0
          ? `${suggestCount} suggest`
          : "";
  return {
    total,
    lockedCount,
    autoCount,
    suggestCount,
    label: detail ? `${base} · ${detail}` : base,
  };
}

/** Human-readable notifications summary. */
export function formatNotificationsSummary(
  notifications: AutonomicNotificationsConfig | undefined,
): string {
  return notifications?.muted === true ? "Muted" : "Active";
}

/** Fetch registered MCP servers from the existing `/api/mcp-servers` endpoint. */
export async function fetchBotMcpServers(
  baseUrl = CORTEX_SERVER_URL,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<readonly BotMcpServerSummary[]> {
  const res = await fetcher(`${baseUrl}/api/mcp-servers`, signal ? { signal } : undefined);
  if (!res.ok) return [];
  const data = (await res.json().catch(() => [])) as unknown;
  return Array.isArray(data) ? (data as BotMcpServerSummary[]) : [];
}

/** Fetch configured spend budgets from the existing `/api/budgets` endpoint. */
export async function fetchBotBudgets(
  baseUrl = CORTEX_SERVER_URL,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<readonly BotBudgetSummary[]> {
  const res = await fetcher(`${baseUrl}/api/budgets`, signal ? { signal } : undefined);
  if (!res.ok) return [];
  const data = (await res.json().catch(() => ({}))) as { budgets?: unknown };
  return Array.isArray(data.budgets) ? (data.budgets as BotBudgetSummary[]) : [];
}

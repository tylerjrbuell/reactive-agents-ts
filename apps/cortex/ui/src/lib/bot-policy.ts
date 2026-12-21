/**
 * Pure helpers & thin API client for Strategy / Tier Profile, Network Egress,
 * and Policy Audit Log controls in `BotSettingsPanel`.
 *
 * Single shared contract with server `services/autonomics-policy.ts` and
 * `services/policy-audit.ts`.
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import type { AutonomicEgressConfig, AutonomicTierProfile } from "./autonomics.js";

/** Supported reasoning strategy options for BotSettingsPanel's Select control. */
export const BOT_STRATEGY_OPTIONS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "", label: "Auto (framework default)" },
  { value: "adaptive", label: "Adaptive" },
  { value: "reactive", label: "ReAct (reactive)" },
  { value: "plan-execute-reflect", label: "Plan · Execute · Reflect" },
  { value: "tree-of-thought", label: "Tree of Thought" },
  { value: "reflexion", label: "Reflexion" },
];

/** Canonical model tier profile options matching `@reactive-agents/reasoning` `TIER_PROFILES`. */
export const BOT_TIER_PROFILE_OPTIONS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "", label: "Auto (inferred from model)" },
  { value: "local", label: "Local" },
  { value: "mid", label: "Mid" },
  { value: "large", label: "Large" },
  { value: "frontier", label: "Frontier" },
];

/** Static display labels for strategy IDs. */
const STRATEGY_LABELS: Readonly<Record<string, string>> = {
  adaptive: "Adaptive",
  reactive: "ReAct",
  "plan-execute-reflect": "Plan · Execute · Reflect",
  "tree-of-thought": "Tree of Thought",
  reflexion: "Reflexion",
  direct: "Direct",
  "code-action": "Code Action",
  blueprint: "Blueprint",
};

/** Static display metadata matching `TIER_PROFILES` in `@reactive-agents/reasoning`. */
export const TIER_PROFILE_SPECS: Readonly<
  Record<
    AutonomicTierProfile,
    { readonly label: string; readonly disclosure: string; readonly note: string }
  >
> = {
  local: {
    label: "Local",
    disclosure: "progressive",
    note: "Tight tool schema budget & compact observations for small local models",
  },
  mid: {
    label: "Mid",
    disclosure: "auto",
    note: "Balanced tool disclosure & context budget for mid-sized models",
  },
  large: {
    label: "Large",
    disclosure: "auto",
    note: "Expanded tool result window & multi-step iteration budget",
  },
  frontier: {
    label: "Frontier",
    disclosure: "full",
    note: "Full tool surface & generous observation budgets for frontier models",
  },
};

/** Human-readable strategy label. */
export function formatStrategyLabel(strategy: string | null | undefined): string {
  const s = strategy?.trim();
  if (!s) return "Auto";
  return STRATEGY_LABELS[s] ?? s;
}

/** Human-readable tier profile label. */
export function formatTierProfileLabel(tier: string | null | undefined): string {
  const t = tier?.trim().toLowerCase();
  if (!t) return "Auto";
  if (t === "local" || t === "mid" || t === "large" || t === "frontier") {
    return TIER_PROFILE_SPECS[t].label;
  }
  return t;
}

/** Compact one-line summary for the Agent card's Strategy & Tier row. */
export function formatStrategyTierSummary(entry: {
  readonly strategy?: string | null;
  readonly tierProfile?: string | null;
}): string {
  const strat = formatStrategyLabel(entry.strategy);
  const tier = entry.tierProfile ? formatTierProfileLabel(entry.tierProfile) : null;
  return tier ? `${strat} · ${tier} tier` : `${strat} · auto tier`;
}

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * Normalize a user-entered domain or `*.domain` wildcard pattern for Network
 * Egress allowlist/denylist chips. Returns `null` when invalid.
 */
export function normalizeEgressHost(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed)) return null;

  let candidate = trimmed;
  if (candidate.startsWith("http://") || candidate.startsWith("https://")) {
    try {
      candidate = new URL(candidate).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    const slashIdx = candidate.indexOf("/");
    if (slashIdx >= 0) candidate = candidate.slice(0, slashIdx);
    const colonIdx = candidate.indexOf(":");
    if (colonIdx >= 0) candidate = candidate.slice(0, colonIdx);
  }

  if (!candidate || candidate.length > 253) return null;
  const wildcard = candidate.startsWith("*.");
  const bare = wildcard ? candidate.slice(2) : candidate;
  if (!bare) return null;

  const labels = bare.split(".");
  if (wildcard && labels.length < 2) return null;
  if (labels.some((l) => !HOST_LABEL_RE.test(l))) return null;
  return wildcard ? `*.${bare}` : bare;
}

/** Add a normalized host chip to a list, rejecting invalid patterns or duplicates. */
export function addEgressHostChip(
  current: readonly string[],
  raw: string,
): { readonly ok: true; readonly hosts: readonly string[] } | { readonly ok: false; readonly error: string } {
  const normalized = normalizeEgressHost(raw);
  if (!normalized) {
    return {
      ok: false,
      error: "Enter a valid hostname (e.g. api.github.com) or wildcard (*.example.com).",
    };
  }
  if (current.includes(normalized)) {
    return { ok: true, hosts: current };
  }
  return { ok: true, hosts: [...current, normalized] };
}

/** Compact one-line summary for the Permissions card's Network Egress row. */
export function formatEgressSummary(egress: AutonomicEgressConfig | null | undefined): string {
  if (!egress) return "Default SSRF guard";
  if (egress.allowOutbound === false) return "Outbound blocked (fail-closed)";
  const parts: string[] = [];
  const allowCount = egress.allowedHosts?.length ?? 0;
  const denyCount = egress.deniedHosts?.length ?? 0;
  if (allowCount > 0) parts.push(`${allowCount} allowed`);
  if (denyCount > 0) parts.push(`${denyCount} denied`);
  if (egress.allowPrivate === true) parts.push("private allowed");
  return parts.length > 0 ? parts.join(" · ") : "Default SSRF guard";
}

/** Decision classification returned by `GET /api/autonomics/:id/audit`. */
export type PolicyAuditDecision = "allow" | "deny" | "approval";

/** Single projected policy audit log entry. */
export interface PolicyAuditEntry {
  readonly id: number;
  readonly ts: number;
  readonly agentId: string;
  readonly runId: string;
  readonly action: string;
  readonly resource: string;
  readonly decision: PolicyAuditDecision;
  readonly reason: string;
  readonly source: string;
}

/** Badge tone for a policy audit decision. */
export function auditDecisionTone(decision: PolicyAuditDecision): "ok" | "bad" | "warn" {
  if (decision === "deny") return "bad";
  if (decision === "approval") return "warn";
  return "ok";
}

/** Human-readable label for a policy audit decision. */
export function auditDecisionLabel(decision: PolicyAuditDecision): string {
  if (decision === "deny") return "Denied";
  if (decision === "approval") return "Approval";
  return "Allowed";
}

/** Fetch recent policy grant/deny decisions for an autonomic. */
export async function fetchBotAuditLog(
  agentId: string,
  limit = 25,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<readonly PolicyAuditEntry[]> {
  const url = `${baseUrl}/api/autonomics/${encodeURIComponent(agentId)}/audit?limit=${encodeURIComponent(String(limit))}`;
  const res = await fetcher(url, signal ? { signal } : undefined);
  if (!res.ok) return [];
  const data = (await res.json().catch(() => ({}))) as { entries?: unknown };
  return Array.isArray(data.entries) ? (data.entries as PolicyAuditEntry[]) : [];
}

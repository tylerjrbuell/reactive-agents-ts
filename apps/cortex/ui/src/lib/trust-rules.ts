/**
 * Pure client helpers and view-model utilities for Settings > Trust Rules and
 * MCP `trustMode` management (Item 341 Wave B).
 */
import type {
  MCPTrustModeWire,
  TrustEffectCeilingWire,
  TrustGrantApprovalPayloadWire,
  TrustScopeWire,
} from "@reactive-agents/ui-core";
import { CORTEX_SERVER_URL } from "./constants.js";

/** Serialized TrustGrant returned by `/api/trust/grants` and `trust.list`. */
export interface TrustGrantWire {
  readonly id: string;
  readonly scope: TrustScopeWire;
  readonly scopeOwnerId: string;
  readonly workspaceRoot?: string;
  readonly target: string;
  readonly effectCeiling?: TrustEffectCeilingWire;
  readonly annotationsHash?: string;
  readonly mcpTrustMode?: MCPTrustModeWire;
  readonly createdAt: number;
  readonly updatedAt?: number;
  readonly expiresAt?: number;
  readonly maxCalls?: number;
  readonly maxCost?: number;
  readonly callsUsed: number;
  readonly costUsed: number;
  readonly revokedAt?: number;
  readonly reason?: string;
  /** True when the server holds this grant in memory only (session-only workspace trust). */
  readonly ephemeral?: boolean;
}

/** Suggested trust rule mined from recent Cortex runs. */
export interface TrustSuggestionWire {
  readonly target: string;
  readonly suggestedScope: TrustScopeWire;
  readonly toolName: string;
  readonly count: number;
  readonly reason: string;
  readonly effectCeiling?: TrustEffectCeilingWire;
}

/** Options for MCP server `trustMode` kit `Select`. */
export const MCP_TRUST_MODE_OPTIONS: readonly {
  readonly value: MCPTrustModeWire;
  readonly label: string;
  readonly description: string;
}[] = [
  {
    value: "ask",
    label: "Ask every time",
    description: "Pause on unannotated or read-only-hinted MCP calls unless a TrustGrant allows them.",
  },
  {
    value: "trust-hints",
    label: "Trust read-only hints",
    description: "Honor the server's readOnlyHint: true annotations; writes and destructive tools still pause.",
  },
  {
    value: "read-only-server",
    label: "Read-only server",
    description: "Treat every non-destructive tool on this server as read-only.",
  },
  {
    value: "trust-all",
    label: "Trust all (non-destructive)",
    description: "Allow non-destructive tools without pausing; destructiveHint still pauses.",
  },
];

/** Select value representing an unset server `trustMode` (defaults to `trust-hints` in `auto` / `answer-for-me`). */
export const MCP_TRUST_MODE_AUTO_DEFAULT_VALUE = "" as const;

/** Options for MCP server `trustMode` kit `Select` including the unset auto-default choice. */
export const MCP_TRUST_MODE_SELECT_OPTIONS: readonly {
  readonly value: "" | MCPTrustModeWire;
  readonly label: string;
  readonly description: string;
}[] = [
  {
    value: MCP_TRUST_MODE_AUTO_DEFAULT_VALUE,
    label: "Auto default: trust read-only hints",
    description:
      "In auto and answer-for-me postures, honor readOnlyHint: true lookups automatically; strict/ask modes still ask.",
  },
  ...MCP_TRUST_MODE_OPTIONS,
];

/**
 * Resolve the explicit saved `MCPTrustModeWire` from a server config, or `""`
 * when unset (so UI selects show `"Auto default: trust read-only hints"` while
 * explicit `"ask"` overrides stay selected as `"Ask every time"`).
 */
export function resolveMcpTrustModeSelectValue(
  config: Record<string, unknown>,
): "" | MCPTrustModeWire {
  const mode = config.trustMode;
  if (
    mode === "ask" ||
    mode === "trust-hints" ||
    mode === "read-only-server" ||
    mode === "trust-all"
  ) {
    return mode;
  }
  if (config.readOnly === true) return "read-only-server";
  if (config.trustAnnotations === true) return "trust-hints";
  return MCP_TRUST_MODE_AUTO_DEFAULT_VALUE;
}

/** Resolve effective `MCPTrustModeWire` from a saved MCP server config object. */
export function resolveMcpTrustMode(
  config: Record<string, unknown>,
  posture?: string,
): MCPTrustModeWire {
  const explicit = resolveMcpTrustModeSelectValue(config);
  if (explicit !== MCP_TRUST_MODE_AUTO_DEFAULT_VALUE) return explicit;
  if (posture === "auto" || posture === "answer-for-me") return "trust-hints";
  return "ask";
}

/** Scope display order and human-readable titles for Settings > Trust Rules. */
export const TRUST_SCOPE_GROUPS: readonly { readonly scope: TrustScopeWire; readonly label: string }[] = [
  { scope: "session", label: "Session" },
  { scope: "bot", label: "Bot" },
  { scope: "workspace", label: "Workspace" },
  { scope: "global", label: "Global" },
];

/** Derived lifecycle status of a TrustGrant at `now`. */
export type TrustGrantStatus = "active" | "expired" | "exhausted" | "revoked";

/** Compute a grant's lifecycle status deterministically at `now`. */
export function grantStatusOf(grant: TrustGrantWire, now: number = Date.now()): TrustGrantStatus {
  if (grant.revokedAt !== undefined) return "revoked";
  if (grant.expiresAt !== undefined && grant.expiresAt <= now) return "expired";
  if (
    (grant.maxCalls !== undefined && grant.callsUsed >= grant.maxCalls) ||
    (grant.maxCost !== undefined && grant.costUsed >= grant.maxCost)
  ) {
    return "exhausted";
  }
  return "active";
}

/** Filter grants by search query, optional scope, and expired/revoked visibility. */
export function filterTrustGrants(
  grants: readonly TrustGrantWire[],
  opts: {
    readonly search?: string;
    readonly scope?: TrustScopeWire | "all";
    readonly showInactive?: boolean;
    readonly now?: number;
  } = {},
): readonly TrustGrantWire[] {
  const q = (opts.search ?? "").trim().toLowerCase();
  const now = opts.now ?? Date.now();
  return grants.filter((g) => {
    if (opts.scope && opts.scope !== "all" && g.scope !== opts.scope) return false;
    if (!opts.showInactive && grantStatusOf(g, now) !== "active") return false;
    if (!q) return true;
    return (
      g.target.toLowerCase().includes(q) ||
      g.scope.toLowerCase().includes(q) ||
      g.scopeOwnerId.toLowerCase().includes(q) ||
      (g.workspaceRoot ?? "").toLowerCase().includes(q) ||
      (g.reason ?? "").toLowerCase().includes(q)
    );
  });
}

/** Group grants cleanly by scope in canonical order (`Session`, `Bot`, `Workspace`, `Global`). */
export function groupGrantsByScope(
  grants: readonly TrustGrantWire[],
): readonly { readonly scope: TrustScopeWire; readonly label: string; readonly grants: readonly TrustGrantWire[] }[] {
  return TRUST_SCOPE_GROUPS.map((g) => ({
    scope: g.scope,
    label: g.label,
    grants: grants.filter((item) => item.scope === g.scope),
  })).filter((group) => group.grants.length > 0);
}

/** Format remaining TTL (`28m left`, `23h left`, `Expired`, or `No expiry`). */
export function formatGrantTtl(expiresAt: number | undefined, now: number = Date.now()): string {
  if (expiresAt === undefined) return "No expiry";
  const remaining = expiresAt - now;
  if (remaining <= 0) return "Expired";
  const mins = Math.ceil(remaining / 60_000);
  if (mins < 60) return `${mins}m left`;
  const hrs = Math.ceil(remaining / 3_600_000);
  if (hrs < 48) return `${hrs}h left`;
  const days = Math.ceil(remaining / 86_400_000);
  return `${days}d left`;
}

/** Format compact usage meters (`3/10 calls`, `$0.04/$1.00`, or `4 calls`). */
export function formatGrantUsage(grant: TrustGrantWire): string {
  const parts: string[] = [];
  if (grant.maxCalls !== undefined) {
    parts.push(`${grant.callsUsed}/${grant.maxCalls} calls`);
  } else if (grant.callsUsed > 0) {
    parts.push(`${grant.callsUsed} call${grant.callsUsed === 1 ? "" : "s"}`);
  }
  if (grant.maxCost !== undefined) {
    parts.push(`$${grant.costUsed.toFixed(2)}/$${grant.maxCost.toFixed(2)}`);
  } else if (grant.costUsed > 0) {
    parts.push(`$${grant.costUsed.toFixed(2)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "Unused";
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** Fetch active/all TrustGrants plus recent-run suggestions from `/api/trust/grants`. */
export async function fetchTrustGrants(
  opts: { readonly includeExpired?: boolean; readonly includeRevoked?: boolean } = {},
  fetchFn: FetchFn = (url, init) => fetch(url, init),
): Promise<
  | { readonly ok: true; readonly grants: readonly TrustGrantWire[]; readonly suggestions: readonly TrustSuggestionWire[] }
  | { readonly ok: false; readonly error: string }
> {
  const params = new URLSearchParams();
  if (opts.includeExpired) params.set("includeExpired", "true");
  if (opts.includeRevoked) params.set("includeRevoked", "true");
  const qs = params.toString();
  try {
    const res = await fetchFn(`${CORTEX_SERVER_URL}/api/trust/grants${qs ? `?${qs}` : ""}`);
    const body = (await res.json().catch(() => ({}))) as {
      grants?: TrustGrantWire[];
      suggestions?: TrustSuggestionWire[];
      error?: string;
    };
    if (!res.ok) return { ok: false, error: body.error ?? `Request failed (${res.status})` };
    return { ok: true, grants: body.grants ?? [], suggestions: body.suggestions ?? [] };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Create or renew a TrustGrant via `POST /api/trust/grants`. */
export async function createTrustGrant(
  payload: TrustGrantApprovalPayloadWire & { readonly scopeOwnerId: string },
  fetchFn: FetchFn = (url, init) => fetch(url, init),
): Promise<{ readonly ok: true; readonly grant: TrustGrantWire } | { readonly ok: false; readonly error: string }> {
  try {
    const res = await fetchFn(`${CORTEX_SERVER_URL}/api/trust/grants`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({}))) as { grant?: TrustGrantWire; error?: string };
    if (!res.ok || !body.grant) return { ok: false, error: body.error ?? `Request failed (${res.status})` };
    return { ok: true, grant: body.grant };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Revoke a TrustGrant via `DELETE /api/trust/grants/:id`. */
export async function revokeTrustGrant(
  id: string,
  reason?: string,
  fetchFn: FetchFn = (url, init) => fetch(url, init),
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const qs = reason?.trim() ? `?reason=${encodeURIComponent(reason.trim())}` : "";
  try {
    const res = await fetchFn(`${CORTEX_SERVER_URL}/api/trust/grants/${encodeURIComponent(id)}${qs}`, {
      method: "DELETE",
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) return { ok: false, error: body.error ?? `Request failed (${res.status})` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

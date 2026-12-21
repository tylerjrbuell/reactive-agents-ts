/**
 * Pure view-model helpers and HTTP clients for Cortex's Seamless
 * Connector-to-Trigger Bridge (`GET /api/connectors/enabled`,
 * `GET /api/connectors/:serverId/resources`, `POST /api/triggers/:id/test-fire`).
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import type { SelectOption } from "./select.js";
import type { PollTriggerResult, TriggerApiResult } from "./triggers.js";

export interface McpPollConfig {
  readonly serverId: string;
  readonly serverName?: string;
  readonly toolName: string;
  readonly toolArgs?: Readonly<Record<string, unknown>>;
  readonly resourceId?: string;
  readonly resourceLabel?: string;
  readonly resourceKind?: string;
  readonly watchMode?: string;
  readonly itemsPath?: string;
  readonly itemIdPath?: string;
  readonly updatedAtPath?: string;
  readonly intervalSec?: number;
  readonly eventName?: string;
  readonly coalesceWindowMs?: number;
  readonly coalesceMaxBatchSize?: number;
  readonly maxConsecutiveFailures?: number;
  readonly maxRunsPerHour?: number;
}

export interface EnabledConnectorSummary {
  readonly serverId: string;
  readonly name: string;
  readonly presetId: string | null;
  readonly tagline: string;
  readonly cachedToolCount: number;
  readonly status: "connected" | "available-lazy";
  readonly ready: true;
}

export interface DiscoveredConnectorResource {
  readonly id: string;
  readonly label: string;
  readonly kind: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface WatchableMcpTool {
  readonly toolName: string;
  readonly rawName: string;
  readonly description?: string;
  readonly resourceArgKey?: string;
  readonly defaultItemsPath?: string;
  readonly defaultItemIdPath?: string;
  readonly defaultUpdatedAtPath?: string;
}

export interface ConnectorResourcesResponse {
  readonly ok: boolean;
  readonly status: "ok" | "disconnected" | "disabled" | "not-found" | "no-discovery-tools";
  readonly serverId: string;
  readonly serverName: string;
  readonly connectorKind: string;
  readonly cached: boolean;
  readonly fetchedAt: number;
  readonly resources: readonly DiscoveredConnectorResource[];
  readonly kinds: readonly string[];
  readonly watchableTools: readonly WatchableMcpTool[];
  readonly message?: string;
}

export const CONNECTOR_CADENCE_OPTIONS: readonly SelectOption[] = [
  { value: "30", label: "Every 30 seconds" },
  { value: "60", label: "Every 1 minute" },
  { value: "120", label: "Every 2 minutes" },
  { value: "300", label: "Every 5 minutes" },
  { value: "900", label: "Every 15 minutes" },
];

export const CONNECTOR_WATCH_MODE_OPTIONS: readonly SelectOption[] = [
  { value: "updates", label: "New or updated items", description: "Fires when items are added or modified" },
  { value: "new_items", label: "New items only", description: "Fires when unseen item IDs appear" },
  { value: "mentions", label: "Mentions & activity", description: "Watches channel/thread activity deltas" },
];

/** Max characters shown for a single-line option description in `Select` menus. */
export const MAX_OPTION_DESC_CHARS = 75;

/**
 * Collapse multi-line whitespace into a single crisp line and clamp to `maxLen`
 * characters so raw MCP tool docs never blow up `Select` dropdown height.
 */
export function clampOptionDescription(
  text: string | undefined,
  maxLen = MAX_OPTION_DESC_CHARS,
): string | undefined {
  if (!text) return undefined;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/** Convert enabled MCP connectors into compact searchable `SelectOption` items with a green ready dot. */
export function toConnectorSelectOptions(
  connectors: readonly EnabledConnectorSummary[],
): readonly SelectOption[] {
  return connectors.map((c) => {
    const toolLabel = `${c.cachedToolCount} ${c.cachedToolCount === 1 ? "tool" : "tools"}`;
    const desc = clampOptionDescription(c.tagline);
    return {
      value: c.serverId,
      label: `${c.name} · ${toolLabel} · Ready`,
      ...(desc ? { description: desc } : {}),
      dot: "ok" as const,
    };
  });
}

/** Convert discovered MCP resources into grouped searchable `SelectOption` items. */
export function toResourceSelectOptions(
  resources: readonly DiscoveredConnectorResource[],
): readonly SelectOption[] {
  return resources.map((r) => ({
    value: r.id,
    label: r.label,
    description: clampOptionDescription(r.id !== r.label ? `${r.kind} · ${r.id}` : r.kind),
    group: r.kind.charAt(0).toUpperCase() + r.kind.slice(1) + "s",
  }));
}

/** Convert watchable read-only MCP tools into searchable `SelectOption` items with 1-line clamped descriptions. */
export function toToolSelectOptions(
  tools: readonly WatchableMcpTool[],
): readonly SelectOption[] {
  return tools.map((t) => {
    const desc = clampOptionDescription(t.description);
    return {
      value: t.toolName,
      label: t.rawName,
      ...(desc ? { description: desc } : {}),
    };
  });
}

/** Build read-only MCP tool arguments binding a selected resource id into its inferred arg key. */
export function buildConnectorToolArgs(
  tool: WatchableMcpTool | undefined,
  resourceId: string,
  existingArgsJson = "",
): Record<string, unknown> {
  let base: Record<string, unknown> = {};
  if (existingArgsJson.trim()) {
    try {
      const parsed: unknown = JSON.parse(existingArgsJson);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        base = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      /* ignore invalid JSON */
    }
  }
  const id = resourceId.trim();
  if (id && tool?.resourceArgKey) {
    base[tool.resourceArgKey] = id;
  }
  return base;
}

/** Pick the best default watchable tool for a connector given an optional selected resource kind. */
export function pickDefaultWatchableTool(
  tools: readonly WatchableMcpTool[],
  resourceKind?: string,
): WatchableMcpTool | undefined {
  if (tools.length === 0) return undefined;
  const k = resourceKind?.trim().toLowerCase();
  if (k) {
    const byKind = tools.find((t) => t.rawName.toLowerCase().includes(k));
    if (byKind) return byKind;
  }
  const withArg = tools.find((t) => Boolean(t.resourceArgKey));
  return withArg ?? tools[0];
}

// ─── HTTP Clients ───

type ApiFetcher = (input: string, init?: RequestInit) => Promise<Response>;

export async function fetchEnabledConnectorsApi(
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<{ readonly connectors: readonly EnabledConnectorSummary[] }>> {
  try {
    const res = await fetcher(`${baseUrl}/api/connectors/enabled`, { method: "GET" });
    if (!res.ok) return { ok: false, status: res.status, error: `Failed to load enabled connectors (${res.status})` };
    const data = (await res.json()) as { readonly connectors: readonly EnabledConnectorSummary[] };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function fetchConnectorResourcesApi(
  serverId: string,
  opts: { readonly kind?: string; readonly query?: string; readonly refresh?: boolean } = {},
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<ConnectorResourcesResponse>> {
  try {
    const sp = new URLSearchParams();
    if (opts.kind) sp.set("kind", opts.kind);
    if (opts.query) sp.set("query", opts.query);
    if (opts.refresh) sp.set("refresh", "1");
    const qs = sp.toString() ? `?${sp.toString()}` : "";
    const res = await fetcher(
      `${baseUrl}/api/connectors/${encodeURIComponent(serverId)}/resources${qs}`,
      { method: "GET" },
    );
    const data = (await res.json()) as ConnectorResourcesResponse;
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: data.message ?? `Resource discovery failed (${res.status})`,
      };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

export async function testFireTriggerApi(
  id: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: ApiFetcher = fetch,
): Promise<TriggerApiResult<PollTriggerResult>> {
  try {
    const res = await fetcher(`${baseUrl}/api/triggers/${encodeURIComponent(id)}/test-fire`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    if (!res.ok) {
      let msg = `Test-Fire failed (${res.status})`;
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === "string" && body.error.trim()) msg = body.error;
      } catch {
        /* ignore */
      }
      return { ok: false, status: res.status, error: msg };
    }
    const data = (await res.json()) as PollTriggerResult;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

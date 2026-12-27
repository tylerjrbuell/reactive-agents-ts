/**
 * Pure client helpers and view-model utilities for the Chat Inspector
 * `Tool Surface` tab (`#653`).
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import { toolSurfaceReasonText } from "./tool-surface-view.js";

/** Display status of a tool on the Chat Inspector Tool Surface. */
export type ChatToolSurfaceStatus = "active" | "lazy" | "owed" | "excluded";

/** MCP annotation classification badge. */
export type ChatToolSurfaceAnnotation = "readOnlyHint" | "unannotated" | "destructive";

/** Governing policy rule explaining how a tool is authorized or gated. */
export interface ChatToolSurfaceGoverningRuleWire {
  readonly kind: "grant" | "mcp-trust-mode" | "posture";
  readonly label: string;
  readonly grantId?: string;
  readonly scope?: string;
  readonly trustMode?: string;
  readonly settingsHref?: string;
}

/** One tool row returned by `GET /api/chat/sessions/:sessionId/tool-surface`. */
export interface ChatToolSurfaceRowWire {
  readonly name: string;
  readonly source: string;
  readonly status: ChatToolSurfaceStatus;
  readonly effect: "read" | "write" | "destructive" | "unknown";
  readonly annotation?: ChatToolSurfaceAnnotation;
  readonly reason: string;
  readonly governingRule: ChatToolSurfaceGoverningRuleWire;
}

/** Full wire payload for the Chat Inspector Tool Surface tab. */
export interface ChatToolSurfaceWire {
  readonly source: "run-event" | "session-config";
  readonly runId?: string;
  readonly iteration?: number;
  readonly resolutions?: number;
  readonly posture: string;
  readonly mcpAutoDefaultNote: string;
  readonly counts: {
    readonly active: number;
    readonly lazy: number;
    readonly owed: number;
    readonly excluded: number;
  };
  readonly rows: readonly ChatToolSurfaceRowWire[];
}

/** Status filter tabs for the Chat Tool Surface list. */
export const CHAT_TOOL_SURFACE_STATUS_FILTERS: readonly {
  readonly id: "all" | ChatToolSurfaceStatus;
  readonly label: string;
}[] = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "lazy", label: "Lazy" },
  { id: "owed", label: "Owed" },
  { id: "excluded", label: "Excluded" },
];

/** Format the prominent summary header (`N active · M lazy`, plus owed count when present). */
export function formatChatToolSurfaceSummary(
  counts: ChatToolSurfaceWire["counts"],
): string {
  const parts = [`${counts.active} active`, `${counts.lazy} lazy`];
  if (counts.owed > 0) parts.push(`${counts.owed} owed`);
  return parts.join(" · ");
}

/** Human-readable status label (`Active`, `Lazy`, `Owed`, `Excluded`). */
export function chatToolSurfaceStatusLabel(status: ChatToolSurfaceStatus): string {
  switch (status) {
    case "active":
      return "Active";
    case "lazy":
      return "Lazy";
    case "owed":
      return "Owed";
    case "excluded":
      return "Excluded";
  }
}

/** Semantic badge tone for a tool surface status. */
export function chatToolSurfaceStatusTone(
  status: ChatToolSurfaceStatus,
): "ok" | "accent" | "warn" | "neutral" {
  switch (status) {
    case "active":
      return "ok";
    case "owed":
      return "accent";
    case "lazy":
      return "neutral";
    case "excluded":
      return "warn";
  }
}

/** Semantic badge tone for a tool effect or MCP annotation. */
export function chatToolSurfaceAnnotationTone(
  row: Pick<ChatToolSurfaceRowWire, "effect" | "annotation">,
): "ok" | "warn" | "bad" | "neutral" {
  if (row.annotation === "destructive" || row.effect === "destructive") return "bad";
  if (row.annotation === "readOnlyHint") return "ok";
  if (row.annotation === "unannotated" || row.effect === "write") return "warn";
  return "neutral";
}

/** Label for the effect/annotation pill (`readOnlyHint`, `unannotated`, `destructive`, or effect). */
export function chatToolSurfaceAnnotationLabel(
  row: Pick<ChatToolSurfaceRowWire, "effect" | "annotation">,
): string {
  return row.annotation ?? row.effect;
}

/** Plain-language reason text for a tool surface row. */
export function formatChatToolSurfaceReason(reason: string): string {
  return toolSurfaceReasonText(reason);
}

/** Filter tool surface rows by status and free-text query (name, source, annotation, rule, reason). */
export function filterChatToolSurfaceRows(
  rows: readonly ChatToolSurfaceRowWire[],
  opts: {
    readonly query?: string;
    readonly status?: "all" | ChatToolSurfaceStatus;
  } = {},
): readonly ChatToolSurfaceRowWire[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const status = opts.status ?? "all";
  return rows.filter((r) => {
    if (status !== "all" && r.status !== status) return false;
    if (!q) return true;
    const haystack = [
      r.name,
      r.source,
      r.status,
      r.effect,
      r.annotation ?? "",
      r.governingRule.label,
      r.reason,
      formatChatToolSurfaceReason(r.reason),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

/** Fetch the Chat Inspector Tool Surface payload from Cortex server. */
export async function fetchChatToolSurface(
  sessionId: string,
  runId?: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true; surface: ChatToolSurfaceWire } | { ok: false; error: string }> {
  try {
    const qs = runId ? `?runId=${encodeURIComponent(runId)}` : "";
    const res = await fetchFn(
      `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/tool-surface${qs}`,
    );
    const body = (await res.json()) as Partial<ChatToolSurfaceWire> & { error?: string };
    if (!res.ok || !Array.isArray(body.rows) || !body.counts) {
      return { ok: false, error: body.error ?? `Failed to load tool surface (${res.status})` };
    }
    return { ok: true, surface: body as ChatToolSurfaceWire };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

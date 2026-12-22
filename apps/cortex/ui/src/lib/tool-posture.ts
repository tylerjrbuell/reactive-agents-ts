/**
 * Shared 3-mode Tool Posture definitions, badge formatting, and live catalog
 * summary client reused across Cortex Chat and Autonomics.
 */
import { CORTEX_SERVER_URL } from "./constants.js";

/** Supported 3-mode Tool Posture values across Chat and Autonomics. */
export type ToolPosture = "auto" | "read-only" | "explicit";

/** Trigger bounding box needed to anchor a fixed compact posture popover. */
export interface PostureTriggerRect {
  readonly left: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

/** Viewport dimensions used to clamp a fixed compact posture popover. */
export interface PostureViewport {
  readonly width: number;
  readonly height: number;
}

/** Computed viewport-relative coordinates for the compact ToolPosturePicker popover. */
export interface PosturePopoverPosition {
  readonly placement: "above" | "below";
  readonly left: number;
  readonly bottom?: number;
  readonly top?: number;
}

/**
 * Compute fixed viewport coordinates for the compact ToolPosturePicker popover so
 * it escapes `overflow-x: auto` toolbars (e.g. ChatQuickBar) without clipping.
 */
export function computePosturePopoverPosition(
  trigger: PostureTriggerRect,
  viewport: PostureViewport,
  popoverWidth = 300,
  gap = 8,
  margin = 12,
  minAboveSpace = 220,
): PosturePopoverPosition {
  const effectiveWidth = Math.min(popoverWidth, Math.max(0, viewport.width - margin * 2));
  const maxLeft = Math.max(margin, viewport.width - effectiveWidth - margin);
  const left = Math.round(Math.min(Math.max(trigger.left, margin), maxLeft));

  if (trigger.top >= minAboveSpace) {
    return {
      placement: "above",
      left,
      bottom: Math.round(Math.max(margin, viewport.height - trigger.top + gap)),
    };
  }
  return {
    placement: "below",
    left,
    top: Math.round(Math.max(margin, trigger.bottom + gap)),
  };
}

/** Live tool catalog counts returned by `GET /api/tools/catalog/summary`. */
export interface ToolCatalogSummary {
  readonly reachableTools: number;
  readonly readOnlyTools: number;
  readonly mutatingTools: number;
  readonly mcpServers: number;
  readonly mcpTools: number;
  readonly mcpServersAvailable: number;
  readonly mcpToolsCached: number;
  readonly mcpServersConnected: number;
  readonly mcpToolsActive: number;
  readonly skills: number;
  readonly disclosure: "discover";
}

/** Display metadata for one Tool Posture option. */
export interface ToolPostureOption {
  readonly value: ToolPosture;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly badgeHint: string;
}

/** Canonical ordered options for the 3-mode Tool Posture picker. */
export const TOOL_POSTURE_OPTIONS: readonly ToolPostureOption[] = [
  {
    value: "auto",
    label: "Auto",
    shortLabel: "Auto",
    description: "Discover safe tools, MCP servers, and skills on demand; gate mutations for approval.",
    badgeHint: "Compact catalog via discover-tools; mutations ask first",
  },
  {
    value: "read-only",
    label: "Read-only",
    shortLabel: "Read-only",
    description: "Discover read, search, and inspect tools only; deny all mutations fail-closed.",
    badgeHint: "Mutations denied by ToolPolicyGate",
  },
  {
    value: "explicit",
    label: "Explicit",
    shortLabel: "Explicit",
    description: "Expose only the exact tools and toolsets you explicitly select.",
    badgeHint: "Strict allowlist with configured approval policy",
  },
] as const;

/** Normalize an unknown posture value into a valid {@link ToolPosture}. */
export function normalizeToolPosture(
  value: unknown,
  fallback: ToolPosture = "auto",
): ToolPosture {
  if (value === "auto" || value === "read-only" || value === "explicit") return value;
  return fallback;
}

/** Lookup display metadata for a {@link ToolPosture}. */
export function toolPostureMeta(posture: ToolPosture): ToolPostureOption {
  return TOOL_POSTURE_OPTIONS.find((o) => o.value === posture) ?? TOOL_POSTURE_OPTIONS[0]!;
}

/** Dynamic Chat empty-state subtitle describing active tool access for a {@link ToolPosture}. */
export function toolPostureEmptyStateCopy(posture: ToolPosture): string {
  if (posture === "auto") {
    return "Safe tools, MCP servers, and skills are discovered on demand. Mutations ask for approval.";
  }
  if (posture === "read-only") {
    return "Read and inspect tools are discovered on demand. Mutations are blocked.";
  }
  return "Only the tools selected below are enabled for this session.";
}

/** Format the live compact badge count for the active posture. */
export function toolPostureBadgeText(
  posture: ToolPosture,
  summary: ToolCatalogSummary | null,
  explicitCount: number,
): string {
  if (posture === "auto") {
    return summary ? `${summary.reachableTools} reachable` : "On demand";
  }
  if (posture === "read-only") {
    return summary ? `${summary.readOnlyTools} read-only` : "Read-only";
  }
  if (summary && summary.reachableTools > 0) {
    return `${explicitCount}/${summary.reachableTools} selected`;
  }
  return `${explicitCount} selected`;
}

/** Format available vs connected MCP server counts clearly for UI stats lines. */
export function formatMcpSummaryLabel(summary: ToolCatalogSummary): string {
  const available = summary.mcpServersAvailable;
  const connected = summary.mcpServersConnected;
  return `${available} MCP (${connected} connected)`;
}

/** Fetch live reachable tool counts from `GET /api/tools/catalog/summary`. */
export async function fetchToolCatalogSummary(
  baseUrl = CORTEX_SERVER_URL,
  fetcher: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<ToolCatalogSummary | null> {
  try {
    const res = await fetcher(`${baseUrl}/api/tools/catalog/summary`, { method: "GET" });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<ToolCatalogSummary>;
    if (typeof data.reachableTools !== "number") return null;
    const mcpServers = typeof data.mcpServers === "number" ? data.mcpServers : 0;
    const mcpTools = typeof data.mcpTools === "number" ? data.mcpTools : 0;
    return {
      reachableTools: data.reachableTools,
      readOnlyTools: typeof data.readOnlyTools === "number" ? data.readOnlyTools : 0,
      mutatingTools: typeof data.mutatingTools === "number" ? data.mutatingTools : 0,
      mcpServers,
      mcpTools,
      mcpServersAvailable:
        typeof data.mcpServersAvailable === "number" ? data.mcpServersAvailable : mcpServers,
      mcpToolsCached: typeof data.mcpToolsCached === "number" ? data.mcpToolsCached : mcpTools,
      mcpServersConnected:
        typeof data.mcpServersConnected === "number" ? data.mcpServersConnected : 0,
      mcpToolsActive: typeof data.mcpToolsActive === "number" ? data.mcpToolsActive : 0,
      skills: typeof data.skills === "number" ? data.skills : 0,
      disclosure: "discover",
    };
  } catch {
    return null;
  }
}

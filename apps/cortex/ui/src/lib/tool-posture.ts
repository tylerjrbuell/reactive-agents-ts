/**
 * Shared 3-mode Tool Posture definitions, badge formatting, and live catalog
 * summary client reused across Cortex Chat and Autonomics.
 */
import { CORTEX_SERVER_URL } from "./constants.js";

/** Canonical 5-mode SDK ApprovalPosture values, ordered most restrictive to most permissive. */
export type CanonicalApprovalPosture =
  | "read-only"
  | "require-approval"
  | "edits-only"
  | "auto"
  | "answer-for-me";

/** All 5 canonical ApprovalPosture values in monotonic narrowing order. */
export const CANONICAL_APPROVAL_POSTURES: readonly CanonicalApprovalPosture[] = [
  "read-only",
  "require-approval",
  "edits-only",
  "auto",
  "answer-for-me",
];

/** Supported Tool Posture values across Chat, Settings, and Autonomics (5 canonical + legacy `explicit`). */
export type ToolPosture = CanonicalApprovalPosture | "explicit";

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
  readonly tooltip: string;
  readonly badgeHint: string;
}

/** Canonical ordered options for the Tool Posture picker (5 canonical postures + legacy `explicit`). */
export const TOOL_POSTURE_OPTIONS: readonly ToolPostureOption[] = [
  {
    value: "read-only",
    label: "Read-only",
    shortLabel: "Read-only",
    description: "Discover read, search, and inspect tools only; deny all mutations fail-closed.",
    tooltip: "Read-only: read tools allowed; all write, destructive, and unannotated tools denied fail-closed.",
    badgeHint: "Mutations denied by ToolPolicyGate",
  },
  {
    value: "require-approval",
    label: "Require approval",
    shortLabel: "Ask",
    description: "Allow read tools; require approval before every write, destructive, or unannotated tool.",
    tooltip: "Require approval: read tools run freely; every write, destructive, or unannotated tool asks first.",
    badgeHint: "Every mutation asks for approval",
  },
  {
    value: "edits-only",
    label: "Edits only",
    shortLabel: "Edits",
    description: "Allow reads and workspace file-edit/file-write; require approval for external or destructive tools.",
    tooltip: "Edits only: read tools plus file-edit and file-write run freely; other writes and destructive tools ask first.",
    badgeHint: "Workspace file edits allowed; other mutations ask",
  },
  {
    value: "auto",
    label: "Auto",
    shortLabel: "Auto",
    description: "Discover safe tools, MCP servers, and skills on demand; gate mutations for approval.",
    tooltip: "Auto: discover safe tools on demand; mutations and unannotated tools ask for approval.",
    badgeHint: "Compact catalog via discover-tools; mutations ask first",
  },
  {
    value: "answer-for-me",
    label: "Answer for me",
    shortLabel: "Judge",
    description: "Auto + System-1 judge approvals when enabled.",
    tooltip: "Auto + System-1 judge approvals when enabled",
    badgeHint: "Auto + System-1 judge approvals when enabled",
  },
  {
    value: "explicit",
    label: "Explicit",
    shortLabel: "Explicit",
    description: "Expose only the exact tools and toolsets you explicitly select.",
    tooltip: "Explicit: strict allowlist with configured approval policy; destructive tools require approval.",
    badgeHint: "Strict allowlist with configured approval policy",
  },
] as const;

/** Normalize an unknown posture value into a valid {@link ToolPosture}. */
export function normalizeToolPosture(
  value: unknown,
  fallback: ToolPosture = "auto",
): ToolPosture {
  if (
    value === "read-only" ||
    value === "require-approval" ||
    value === "edits-only" ||
    value === "auto" ||
    value === "answer-for-me" ||
    value === "explicit"
  ) {
    return value;
  }
  return fallback;
}

/** Lookup display metadata for a {@link ToolPosture}. */
export function toolPostureMeta(posture: ToolPosture): ToolPostureOption {
  return TOOL_POSTURE_OPTIONS.find((o) => o.value === posture) ?? TOOL_POSTURE_OPTIONS[3]!;
}

/** Dynamic Chat empty-state subtitle describing active tool access for a {@link ToolPosture}. */
export function toolPostureEmptyStateCopy(posture: ToolPosture): string {
  switch (posture) {
    case "read-only":
      return "Read and inspect tools are discovered on demand. Mutations are blocked.";
    case "require-approval":
      return "Read tools run freely. Every write, destructive, or unannotated tool asks for approval.";
    case "edits-only":
      return "Read tools and workspace file edits run freely. External and destructive tools ask for approval.";
    case "auto":
      return "Safe tools, MCP servers, and skills are discovered on demand. Mutations ask for approval.";
    case "answer-for-me":
      return "Auto + System-1 judge approvals when enabled.";
    case "explicit":
      return "Only the tools selected below are enabled for this session.";
  }
}

/** Format the live compact badge count for the active posture. */
export function toolPostureBadgeText(
  posture: ToolPosture,
  summary: ToolCatalogSummary | null,
  explicitCount: number,
): string {
  if (posture === "read-only") {
    return summary ? `${summary.readOnlyTools} read-only` : "Read-only";
  }
  if (posture === "explicit") {
    if (summary && summary.reachableTools > 0) {
      return `${explicitCount}/${summary.reachableTools} selected`;
    }
    return `${explicitCount} selected`;
  }
  return summary ? `${summary.reachableTools} reachable` : "On demand";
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

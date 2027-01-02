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
    description: "Read-only scoped shell (ls, git log, rg, jq) + read-only files & search; zero mutations.",
    tooltip: "Read-only: read-only scoped shell (ls, git log, rg, jq), read-only files, and search; all mutations denied fail-closed.",
    badgeHint: "Read-only scoped shell + read tools; mutations denied",
  },
  {
    value: "require-approval",
    label: "Require approval",
    shortLabel: "Ask",
    description: "Allow read tools; require approval before every mutation, shell call, or unannotated tool.",
    tooltip: "Require approval: read tools run freely; every mutation, shell call, or unannotated tool asks first.",
    badgeHint: "All mutations & shell calls pause for approval",
  },
  {
    value: "edits-only",
    label: "Edits only",
    shortLabel: "Edits",
    description: "Allow reads and workspace file edits; shell & destructive calls require approval.",
    tooltip: "Edits only: read tools plus workspace file-edit/file-write run freely; shell, external, and destructive tools ask first.",
    badgeHint: "Workspace file edits allowed; shell & destructive ask",
  },
  {
    value: "auto",
    label: "Auto",
    shortLabel: "Auto",
    description: "Lean coding core: classified host shell + workspace file edits/reads + search + cortex; destructive, unknown & untrusted runners pause for approval.",
    tooltip: "Auto: lean shell-native coding core (classified host shell, file-read/edit/write, grep, list-directory, web-search, cortex); destructive, unknown, and untrusted runners ask first.",
    badgeHint: "Lean coding core + classified shell; risky calls ask",
  },
  {
    value: "answer-for-me",
    label: "Answer for me",
    shortLabel: "Judge",
    description: "Auto lean coding core + System-1 judge approvals for paused calls when enabled.",
    tooltip: "Auto lean coding core + System-1 judge approvals when enabled",
    badgeHint: "Auto lean core + System-1 judge approvals",
  },
  {
    value: "explicit",
    label: "Explicit",
    shortLabel: "Explicit",
    description: "Expose only the exact tools, toolsets, and shell options you explicitly select.",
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
      return "Read-only scoped shell (ls, git log, rg, jq), read-only files, and search are active. Mutations are blocked.";
    case "require-approval":
      return "Read tools run freely. Every mutation, shell call, or unannotated tool asks for approval.";
    case "edits-only":
      return "Read tools and workspace file edits run freely. Shell, external, and destructive tools ask for approval.";
    case "auto":
      return "Lean coding core is active: classified host shell, workspace file tools, search, and cortex. Destructive or unknown calls ask for approval.";
    case "answer-for-me":
      return "Auto lean coding core + System-1 judge approvals when enabled.";
    case "explicit":
      return "Only the tools selected below are enabled for this session.";
  }
}

/** Truthful runtime summary of active shell & core tools for the Chat Session Settings Tools tab. */
export function postureRuntimeSummary(posture: ToolPosture): string {
  switch (posture) {
    case "auto":
      return "Lean coding core active: classified host shell + file-read/edit/write + grep/list-directory + web-search + cortex.";
    case "read-only":
      return "Read-only scoped shell (ls, git log, rg, jq) + read-only files + search. Zero mutations.";
    case "edits-only":
      return "Workspace file edits allowed; shell & destructive calls require approval.";
    case "require-approval":
      return "Read tools run freely; all mutations & shell calls pause for approval.";
    case "answer-for-me":
      return "Auto lean coding core + System-1 judgment for paused calls.";
    case "explicit":
      return "Custom allowlist: only the Quick picks, additional tools, and shell options selected below are active.";
  }
}

/** Truthful host-shell status note shown in the Tools tab when a non-explicit posture manages shell access. */
export function postureShellSummary(posture: ToolPosture): string | undefined {
  switch (posture) {
    case "auto":
      return "Classified host shell is already active under Auto posture (safe reads/writes run; destructive, unknown, and untrusted runners pause for approval). Enable full host shell below only to override with custom Explicit rules.";
    case "answer-for-me":
      return "Classified host shell is already active under Answer for me posture (with System-1 judgment for paused calls). Enable full host shell below only to override with custom Explicit rules.";
    case "read-only":
      return "Read-only scoped shell (ls, git log, rg, jq) is already active under Read-only posture with zero mutations. Enabling full host shell below switches this session to Explicit posture.";
    case "edits-only":
      return "Managed by Edits only posture (workspace file edits run; shell & destructive calls require approval). Enabling full host shell below switches this session to Explicit posture.";
    case "require-approval":
      return "Managed by Require approval posture (all mutations & shell calls pause for approval). Enabling full host shell below switches this session to Explicit posture.";
    case "explicit":
      return undefined;
  }
}

/** Compact Tools section header badge for a posture-managed session. */
export function postureToolsBadge(posture: ToolPosture, explicitCount: number): string {
  switch (posture) {
    case "auto":
      return "Auto · lean core";
    case "read-only":
      return "Read-only · scoped shell";
    case "edits-only":
      return "Edits only";
    case "require-approval":
      return "Require approval";
    case "answer-for-me":
      return "Answer for me · lean core";
    case "explicit":
      return `${explicitCount} selected`;
  }
}

/** Parenthetical tool-set note for `disclosureSummary` when a posture manages the active tool set. */
export function postureDisclosureNote(posture: ToolPosture): string | undefined {
  switch (posture) {
    case "auto":
      return "managed by Auto posture — lean coding core";
    case "answer-for-me":
      return "managed by Answer for me posture — lean coding core";
    case "read-only":
      return "managed by Read-only posture — scoped shell + read tools";
    case "edits-only":
      return "managed by Edits only posture";
    case "require-approval":
      return "managed by Require approval posture";
    case "explicit":
      return undefined;
  }
}

/** Format the live compact badge count for the active posture (active vs lazy, never misleading reachable totals). */
export function toolPostureBadgeText(
  posture: ToolPosture,
  summary: ToolCatalogSummary | null,
  explicitCount: number,
  addedCount = 0,
): string {
  if (posture === "explicit") return `${explicitCount} active`;
  const lean = posture === "auto" || posture === "answer-for-me";
  if (!summary) return lean ? `${9 + addedCount} active` : posture === "read-only" ? "Read-only" : "On demand";
  const lazy = Math.max(0, summary.mcpToolsCached - summary.mcpToolsActive);
  // `load_mcp_server` while an MCP server is left to load, and outside the lean core the Cortex tool.
  // A lean-core chat that asks for the Cortex tool counts it in `addedCount` (`chatAddedToolCount`).
  const host = (lazy > 0 ? 1 : 0) + (lean ? 0 : 1);
  // Lean core: 6 file and search tools, the shell, 2 worker tools and what the session added
  // (`addedToolCount`). Read-only: the read tools and the shell.
  const own = lean
    ? 9 + addedCount
    : posture === "read-only"
      ? Math.max(5, summary.readOnlyTools - summary.mcpToolsCached + 1)
      : Math.max(0, summary.reachableTools - summary.mcpToolsCached);
  const active = own + host + summary.mcpToolsActive;
  return lazy > 0 ? `${active} active · ${lazy} lazy` : `${active} active`;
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
    };
  } catch {
    return null;
  }
}

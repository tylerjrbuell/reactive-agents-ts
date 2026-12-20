/**
 * Shared 3-mode Tool Posture definitions, badge formatting, and live catalog
 * summary client reused across Cortex Chat and Autonomics.
 */
import { CORTEX_SERVER_URL } from "./constants.js";

/** Supported 3-mode Tool Posture values across Chat and Autonomics. */
export type ToolPosture = "auto" | "read-only" | "explicit";

/** Live tool catalog counts returned by `GET /api/tools/catalog/summary`. */
export interface ToolCatalogSummary {
  readonly reachableTools: number;
  readonly readOnlyTools: number;
  readonly mutatingTools: number;
  readonly mcpServers: number;
  readonly mcpTools: number;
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

/** Fetch live reachable tool counts from `GET /api/tools/catalog/summary`. */
export async function fetchToolCatalogSummary(
  baseUrl = CORTEX_SERVER_URL,
  fetcher: typeof fetch = fetch,
): Promise<ToolCatalogSummary | null> {
  try {
    const res = await fetcher(`${baseUrl}/api/tools/catalog/summary`, { method: "GET" });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<ToolCatalogSummary>;
    if (typeof data.reachableTools !== "number") return null;
    return {
      reachableTools: data.reachableTools,
      readOnlyTools: typeof data.readOnlyTools === "number" ? data.readOnlyTools : 0,
      mutatingTools: typeof data.mutatingTools === "number" ? data.mutatingTools : 0,
      mcpServers: typeof data.mcpServers === "number" ? data.mcpServers : 0,
      mcpTools: typeof data.mcpTools === "number" ? data.mcpTools : 0,
      skills: typeof data.skills === "number" ? data.skills : 0,
      disclosure: "discover",
    };
  } catch {
    return null;
  }
}

/**
 * Pure view-model helpers and thin fetcher for the Curated Connector Gallery
 * (`components/tools/ConnectorGallery.svelte`).
 *
 * Reuses existing single shared backend resources:
 * - `GET /api/connectors` (`services/connector-gallery.ts`)
 * - Existing `/api/mcp-servers` save/enable/test/OAuth flows (`lib/tools-page-data.ts`)
 * - Existing `/autonomics` Triggers & Event Rules Engine (`Item 159`)
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import { EMPTY_MCP_DRAFT, type McpDraft } from "./tool-workshop.js";

export type ConnectorCategory =
  | "engineering"
  | "communication"
  | "knowledge"
  | "automation"
  | "analytics";

export type ConnectorTransportKind = "docker" | "stdio" | "streamable-http" | "oauth";

export type ConnectorLiveStatus =
  | "connected"
  | "available-lazy"
  | "disabled"
  | "needs-sign-in"
  | "error"
  | "not-configured";

export interface ConnectorWebhookEvent {
  readonly eventName: string;
  readonly label: string;
  readonly description: string;
  readonly defaultWebhookPath: string;
}

export interface ConnectorDraftTemplate {
  readonly name: string;
  readonly transport: "stdio" | "streamable-http" | "sse";
  readonly command?: string;
  readonly args?: readonly string[];
  readonly endpoint?: string;
  readonly requiredEnv: readonly string[];
  readonly requiredHeaders: readonly string[];
  readonly oauthSupported: boolean;
}

export interface ConnectorGalleryItem {
  readonly id: string;
  readonly name: string;
  readonly tagline: string;
  readonly description: string;
  readonly category: ConnectorCategory;
  readonly transports: readonly ConnectorTransportKind[];
  readonly recommendedTransport: ConnectorTransportKind;
  readonly dockerImage?: string;
  readonly isDocker: boolean;
  readonly activeTransport: ConnectorTransportKind | null;
  readonly status: ConnectorLiveStatus;
  readonly configuredServerId: string | null;
  readonly configuredServerName: string | null;
  readonly enabled: boolean;
  readonly cachedToolCount: number;
  readonly lastCheckedAt: number | null;
  readonly requiredEnv: readonly string[];
  readonly requiredHeaders: readonly string[];
  readonly configuredEnvKeys: readonly string[];
  readonly configuredHeaderKeys: readonly string[];
  readonly oauthSupported: boolean;
  readonly defaultDraft: ConnectorDraftTemplate;
  readonly dockerDraft?: ConnectorDraftTemplate;
  readonly webhookEvents: readonly ConnectorWebhookEvent[];
}

export interface ConnectorGalleryResponse {
  readonly connectors: readonly ConnectorGalleryItem[];
  readonly categories: readonly ConnectorCategory[];
}

export const CATEGORY_LABELS: Readonly<Record<ConnectorCategory | "all", string>> = {
  all: "All",
  engineering: "Engineering",
  communication: "Communication",
  knowledge: "Knowledge",
  automation: "Automation",
  analytics: "Analytics",
};

/** Fetch live merged connector presets from `GET /api/connectors`. */
export async function fetchConnectorGallery(
  baseUrl: string = CORTEX_SERVER_URL,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ConnectorGalleryResponse> {
  const res = await fetcher(`${baseUrl}/api/connectors`, signal ? { signal } : undefined);
  if (!res.ok) {
    throw new Error(`Connector gallery failed (${res.status})`);
  }
  return (await res.json()) as ConnectorGalleryResponse;
}

/** Filter connectors by search text, category, and optional Docker-only toggle. */
export function filterConnectors(
  items: readonly ConnectorGalleryItem[],
  opts: {
    readonly search?: string;
    readonly category?: ConnectorCategory | "all";
    readonly dockerOnly?: boolean;
  },
): readonly ConnectorGalleryItem[] {
  const needle = (opts.search ?? "").trim().toLowerCase();
  const cat = opts.category ?? "all";
  const dockerOnly = opts.dockerOnly === true;

  return items.filter((item) => {
    if (cat !== "all" && item.category !== cat) return false;
    if (dockerOnly && !item.transports.includes("docker")) return false;
    if (!needle) return true;
    const hay = [
      item.id,
      item.name,
      item.tagline,
      item.description,
      item.category,
      item.dockerImage ?? "",
      ...item.transports,
      ...item.requiredEnv,
      ...item.webhookEvents.map((e) => `${e.eventName} ${e.label}`),
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(needle);
  });
}

/** Map a live connector status to a Cortex kit Badge tone and plain label. */
export function connectorStatusBadge(status: ConnectorLiveStatus): {
  readonly label: string;
  readonly tone: "ok" | "io" | "warn" | "bad" | "neutral";
} {
  switch (status) {
    case "connected":
      return { label: "Connected", tone: "ok" };
    case "available-lazy":
      return { label: "Available (lazy)", tone: "io" };
    case "disabled":
      return { label: "Disabled", tone: "neutral" };
    case "needs-sign-in":
      return { label: "Needs sign-in", tone: "warn" };
    case "error":
      return { label: "Error", tone: "bad" };
    case "not-configured":
    default:
      return { label: "Not configured", tone: "neutral" };
  }
}

/** Human-readable transport badge label. */
export function transportBadgeLabel(transport: ConnectorTransportKind): string {
  switch (transport) {
    case "docker":
      return "Docker";
    case "stdio":
      return "stdio";
    case "streamable-http":
      return "HTTP";
    case "oauth":
      return "OAuth";
  }
}

/**
 * Convert a connector preset template into an `McpDraft` for the existing
 * `ServerForm.svelte` modal/drawer. Never injects fake secret values.
 */
export function presetToMcpDraft(
  item: Pick<ConnectorGalleryItem, "defaultDraft" | "dockerDraft">,
  opts: { readonly useDocker?: boolean } = {},
): McpDraft {
  const tpl = opts.useDocker && item.dockerDraft ? item.dockerDraft : item.defaultDraft;
  const envSkeleton =
    tpl.requiredEnv.length > 0
      ? JSON.stringify(
          Object.fromEntries(tpl.requiredEnv.map((k) => [k, `{{secret.${k}}}`])),
          null,
          2,
        )
      : "";
  const headersSkeleton =
    tpl.requiredHeaders.length > 0
      ? JSON.stringify(
          Object.fromEntries(
            tpl.requiredHeaders.map((k) => [
              k,
              k.toLowerCase() === "authorization" ? "Bearer {{secret.API_TOKEN}}" : `{{secret.${k.toUpperCase()}}}`,
            ]),
          ),
          null,
          2,
        )
      : "";

  return {
    ...EMPTY_MCP_DRAFT,
    name: tpl.name,
    transport: tpl.transport,
    command: tpl.command ?? "",
    args: tpl.args ? tpl.args.join(", ") : "",
    endpoint: tpl.endpoint ?? "",
    env: envSkeleton,
    headers: headersSkeleton,
  };
}

/** Build a deep-link into `/autonomics` Triggers pre-seeded with a connector event & webhook path. */
export function connectorTriggerHref(eventName: string, webhookPath: string): string {
  const params = new URLSearchParams({
    tab: "triggers",
    newTriggerEvent: eventName,
    webhookPath,
  });
  return `/autonomics?${params.toString()}`;
}

/** Build a 1-click deep-link into `/autonomics` Triggers with `TriggerBuilder` pre-selected for an enabled MCP connector. */
export function connectorAutomateHref(serverId: string): string {
  const params = new URLSearchParams({
    tab: "triggers",
    connector: serverId,
  });
  return `/autonomics?${params.toString()}`;
}

/** Compact live summary counts for the gallery header bar. */
export function summarizeGalleryCounts(items: readonly ConnectorGalleryItem[]): {
  readonly total: number;
  readonly connected: number;
  readonly available: number;
  readonly dockerCount: number;
  readonly label: string;
} {
  const total = items.length;
  const connected = items.filter((i) => i.status === "connected").length;
  const available = items.filter((i) => i.status === "available-lazy").length;
  const dockerCount = items.filter((i) => i.transports.includes("docker")).length;
  const parts: string[] = [];
  if (connected > 0) parts.push(`${connected} connected`);
  if (available > 0) parts.push(`${available} lazy`);
  if (parts.length === 0) parts.push(`${total} presets`);
  return {
    total,
    connected,
    available,
    dockerCount,
    label: parts.join(" · "),
  };
}

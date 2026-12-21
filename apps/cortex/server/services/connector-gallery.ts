/**
 * Curated Connector Gallery service for Cortex.
 *
 * Single shared backend resource consumed by:
 * - `GET /api/connectors` (`api/connectors.ts`)
 * - Lab > Tools > Connectors UI (`ConnectorGallery.svelte`)
 * - Cortex Chat `list_connector_presets` tool (`cortex-desk-chat-tools.ts`)
 *
 * Merges curated MCP presets (including Docker MCP registry images) against real
 * saved rows in `mcp_servers` and `mcp_cached_tools`. Never reads or emits raw
 * env, header, or OAuth secret values — only key names and live status metadata.
 */
import type { MCPServerConfig } from "@reactive-agents/runtime";
import {
  listCachedToolsForServers,
  listMcpServers,
  parseMcpConfig,
  type McpServerRow,
} from "../db/mcp-queries.js";

/** Database handle matching `db/mcp-queries.ts` (avoids new `bun:sqlite` imports). */
export type ConnectorGalleryDb = Parameters<typeof listMcpServers>[0];

/** Curated gallery category. */
export type ConnectorCategory =
  | "engineering"
  | "communication"
  | "knowledge"
  | "automation"
  | "analytics";

/** Ordered gallery categories for filter pills. */
export const CONNECTOR_CATEGORIES: readonly ConnectorCategory[] = [
  "engineering",
  "communication",
  "knowledge",
  "automation",
  "analytics",
];

/** Transport badge rendered in the gallery. */
export type ConnectorTransportKind = "docker" | "stdio" | "streamable-http" | "oauth";

/** Live merged status for a connector preset. */
export type ConnectorLiveStatus =
  | "connected"
  | "available-lazy"
  | "disabled"
  | "needs-sign-in"
  | "error"
  | "not-configured";

/** Webhook event preset linking a connector into the Item 159 Triggers engine. */
export interface ConnectorWebhookEvent {
  readonly eventName: string;
  readonly label: string;
  readonly description: string;
  readonly defaultWebhookPath: string;
}

/** Pre-filled server config template (secret values are ALWAYS omitted). */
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

/** Static curated connector preset definition. */
export interface ConnectorPreset {
  readonly id: string;
  readonly name: string;
  readonly tagline: string;
  readonly description: string;
  readonly category: ConnectorCategory;
  readonly transports: readonly ConnectorTransportKind[];
  readonly recommendedTransport: ConnectorTransportKind;
  readonly dockerImage?: string;
  readonly defaultDraft: ConnectorDraftTemplate;
  readonly dockerDraft?: ConnectorDraftTemplate;
  readonly webhookEvents: readonly ConnectorWebhookEvent[];
  readonly matchHints: readonly string[];
}

/** Live merged connector entry returned by `listConnectorGallery` and `GET /api/connectors`. */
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

/** Options for `listConnectorGallery`. */
export interface ConnectorGalleryOptions {
  readonly connectedServerNames?: ReadonlySet<string>;
}

const AUTH_ERROR_RE =
  /\b(401|403|unauthorized|unauthenticated|oauth|sign[- ]?in|auth(?:entication)?\s+required)\b/i;

/** Curated flagship connector presets (GitHub, Slack, Linear, Notion, Google, Discord, Playwright, Umami). */
export const CONNECTOR_PRESETS: readonly ConnectorPreset[] = [
  {
    id: "github",
    name: "GitHub",
    tagline: "Repositories, pull requests, issues, and CI checks",
    description:
      "Inspect code, review pull requests, triage issues, and react to CI failures using GitHub's official Docker or stdio MCP server.",
    category: "engineering",
    transports: ["docker", "stdio", "streamable-http"],
    recommendedTransport: "docker",
    dockerImage: "ghcr.io/github/github-mcp-server",
    defaultDraft: {
      name: "github",
      transport: "stdio",
      command: "docker",
      args: [
        "run",
        "--rm",
        "-i",
        "-e",
        "GITHUB_PERSONAL_ACCESS_TOKEN",
        "ghcr.io/github/github-mcp-server",
      ],
      requiredEnv: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
      requiredHeaders: [],
      oauthSupported: false,
    },
    dockerDraft: {
      name: "github",
      transport: "stdio",
      command: "docker",
      args: [
        "run",
        "--rm",
        "-i",
        "-e",
        "GITHUB_PERSONAL_ACCESS_TOKEN",
        "ghcr.io/github/github-mcp-server",
      ],
      requiredEnv: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
      requiredHeaders: [],
      oauthSupported: false,
    },
    webhookEvents: [
      {
        eventName: "github.pr.opened",
        label: "PR opened",
        description: "Trigger when a pull request is opened or marked ready for review",
        defaultWebhookPath: "/webhooks/github",
      },
      {
        eventName: "github.ci.failed",
        label: "CI failed",
        description: "Trigger when a workflow run or check suite finishes with failure",
        defaultWebhookPath: "/webhooks/github",
      },
    ],
    matchHints: ["github", "github-mcp-server"],
  },
  {
    id: "slack",
    name: "Slack",
    tagline: "Channels, threads, search, and team notifications",
    description:
      "Read channel context, post concise status updates, and route team alerts from autonomous bots into Slack.",
    category: "communication",
    transports: ["docker", "stdio"],
    recommendedTransport: "docker",
    dockerImage: "mcp/slack",
    defaultDraft: {
      name: "slack",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "-e", "SLACK_BOT_TOKEN", "-e", "SLACK_TEAM_ID", "mcp/slack"],
      requiredEnv: ["SLACK_BOT_TOKEN", "SLACK_TEAM_ID"],
      requiredHeaders: [],
      oauthSupported: false,
    },
    dockerDraft: {
      name: "slack",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "-e", "SLACK_BOT_TOKEN", "-e", "SLACK_TEAM_ID", "mcp/slack"],
      requiredEnv: ["SLACK_BOT_TOKEN", "SLACK_TEAM_ID"],
      requiredHeaders: [],
      oauthSupported: false,
    },
    webhookEvents: [
      {
        eventName: "slack.message.received",
        label: "Channel mention",
        description: "Trigger when a Slack Events API mention or message arrives",
        defaultWebhookPath: "/webhooks/slack",
      },
    ],
    matchHints: ["slack", "server-slack"],
  },
  {
    id: "linear",
    name: "Linear",
    tagline: "Issues, cycles, project status, and triage workflows",
    description:
      "Query team backlogs, update issue states, and wake autonomics automatically when high-priority issues are filed.",
    category: "engineering",
    transports: ["streamable-http", "oauth"],
    recommendedTransport: "oauth",
    defaultDraft: {
      name: "linear",
      transport: "streamable-http",
      endpoint: "https://mcp.linear.app/mcp",
      requiredEnv: [],
      requiredHeaders: [],
      oauthSupported: true,
    },
    webhookEvents: [
      {
        eventName: "linear.issue.created",
        label: "Issue created",
        description: "Trigger when a new Linear issue is created in a tracked team",
        defaultWebhookPath: "/webhooks/linear",
      },
    ],
    matchHints: ["linear", "mcp.linear.app"],
  },
  {
    id: "notion",
    name: "Notion",
    tagline: "Pages, databases, wikis, and structured workspace search",
    description:
      "Search workspace docs, append meeting notes, and keep living runbooks synchronized with your agents.",
    category: "knowledge",
    transports: ["streamable-http", "oauth", "docker"],
    recommendedTransport: "oauth",
    dockerImage: "mcp/notion",
    defaultDraft: {
      name: "notion",
      transport: "streamable-http",
      endpoint: "https://mcp.notion.com/mcp",
      requiredEnv: [],
      requiredHeaders: [],
      oauthSupported: true,
    },
    dockerDraft: {
      name: "notion",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "-e", "OPENAPI_MCP_HEADERS", "mcp/notion"],
      requiredEnv: ["OPENAPI_MCP_HEADERS"],
      requiredHeaders: [],
      oauthSupported: false,
    },
    webhookEvents: [
      {
        eventName: "notion.page.updated",
        label: "Page updated",
        description: "Trigger when a tracked Notion page or database entry changes",
        defaultWebhookPath: "/webhooks/notion",
      },
    ],
    matchHints: ["notion", "mcp.notion.com"],
  },
  {
    id: "google",
    name: "Google Workspace",
    tagline: "Drive files, Docs, Sheets, and Calendar context",
    description:
      "Read Drive documents, query spreadsheets, and pull calendar context into chat or scheduled autonomics.",
    category: "knowledge",
    transports: ["docker", "stdio", "oauth"],
    recommendedTransport: "docker",
    dockerImage: "mcp/gdrive",
    defaultDraft: {
      name: "google",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "-e", "GDRIVE_CREDENTIALS_PATH", "mcp/gdrive"],
      requiredEnv: ["GDRIVE_CREDENTIALS_PATH"],
      requiredHeaders: [],
      oauthSupported: true,
    },
    dockerDraft: {
      name: "google",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "-e", "GDRIVE_CREDENTIALS_PATH", "mcp/gdrive"],
      requiredEnv: ["GDRIVE_CREDENTIALS_PATH"],
      requiredHeaders: [],
      oauthSupported: true,
    },
    webhookEvents: [],
    matchHints: ["google", "gdrive", "google-workspace", "gmail"],
  },
  {
    id: "discord",
    name: "Discord",
    tagline: "Server channels, community threads, and bot alerts",
    description:
      "Monitor community channels, post build digests, and respond to questions in Discord guilds.",
    category: "communication",
    transports: ["stdio", "streamable-http"],
    recommendedTransport: "stdio",
    defaultDraft: {
      name: "discord",
      transport: "stdio",
      command: "npx",
      args: ["-y", "mcp-discord"],
      requiredEnv: ["DISCORD_TOKEN"],
      requiredHeaders: [],
      oauthSupported: false,
    },
    webhookEvents: [
      {
        eventName: "discord.message.received",
        label: "Message received",
        description: "Trigger when a Discord webhook or gateway message arrives",
        defaultWebhookPath: "/webhooks/discord",
      },
    ],
    matchHints: ["discord"],
  },
  {
    id: "playwright",
    name: "Playwright",
    tagline: "Headless browser automation, DOM snapshots, and QA",
    description:
      "Navigate web apps, capture accessibility trees, verify layouts, and run end-to-end checks in an isolated container or local runner.",
    category: "automation",
    transports: ["docker", "stdio"],
    recommendedTransport: "docker",
    dockerImage: "mcp/playwright",
    defaultDraft: {
      name: "playwright",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "--init", "mcp/playwright"],
      requiredEnv: [],
      requiredHeaders: [],
      oauthSupported: false,
    },
    dockerDraft: {
      name: "playwright",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "--init", "mcp/playwright"],
      requiredEnv: [],
      requiredHeaders: [],
      oauthSupported: false,
    },
    webhookEvents: [],
    matchHints: ["playwright"],
  },
  {
    id: "umami",
    name: "Umami",
    tagline: "Privacy-first web analytics, funnels, and realtime traffic",
    description:
      "Query website traffic, retention, funnels, and realtime visitor metrics directly from your Umami analytics instance.",
    category: "analytics",
    transports: ["streamable-http", "stdio"],
    recommendedTransport: "streamable-http",
    defaultDraft: {
      name: "umami",
      transport: "streamable-http",
      endpoint: "https://api.umami.is/mcp",
      requiredEnv: [],
      requiredHeaders: ["Authorization"],
      oauthSupported: false,
    },
    webhookEvents: [],
    matchHints: ["umami"],
  },
];

function isDockerCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const trimmed = command.trim().toLowerCase();
  return trimmed === "docker" || trimmed.endsWith("/docker");
}

/** Extract the Docker image reference from a `docker run ... <image>` args array, if present. */
export function extractDockerImageFromArgs(args: unknown): string | undefined {
  if (!Array.isArray(args)) return undefined;
  const tokens = args.filter((a): a is string => typeof a === "string" && a.trim().length > 0);
  const runIdx = tokens.indexOf("run");
  const start = runIdx >= 0 ? runIdx + 1 : 0;
  let skipNext = false;
  const flagsWithValue = new Set(["-e", "--env", "-v", "--volume", "-p", "--publish", "--name", "--network", "-w", "--workdir", "--entrypoint", "-u", "--user"]);
  for (let i = start; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (flagsWithValue.has(tok)) {
      skipNext = true;
      continue;
    }
    if (tok.startsWith("-")) continue;
    return tok;
  }
  return undefined;
}

function matchServerForPreset(
  preset: ConnectorPreset,
  rows: readonly { row: McpServerRow; config: MCPServerConfig | null }[],
): { row: McpServerRow; config: MCPServerConfig | null } | undefined {
  const idLower = preset.id.toLowerCase();
  // Exact name match first
  const exact = rows.find((r) => r.row.name.trim().toLowerCase() === idLower);
  if (exact) return exact;

  // Hint match against name, endpoint, or docker image
  for (const candidate of rows) {
    const cfg = candidate.config;
    const hay = [
      candidate.row.name,
      typeof cfg?.endpoint === "string" ? cfg.endpoint : "",
      typeof cfg?.command === "string" ? cfg.command : "",
      ...(Array.isArray(cfg?.args)
        ? cfg.args.filter((a): a is string => typeof a === "string")
        : []),
    ]
      .join(" ")
      .toLowerCase();
    if (preset.matchHints.some((hint) => hay.includes(hint.toLowerCase()))) {
      return candidate;
    }
  }
  return undefined;
}

function deriveStatus(
  row: McpServerRow,
  connectedNames: ReadonlySet<string>,
): ConnectorLiveStatus {
  if (row.enabled === 0) return "disabled";
  if (row.last_status === "error") {
    if (typeof row.last_error === "string" && AUTH_ERROR_RE.test(row.last_error)) {
      return "needs-sign-in";
    }
    return "error";
  }
  if (row.last_status === "ok" || connectedNames.has(row.name)) {
    return "connected";
  }
  return "available-lazy";
}

function deriveActiveTransport(
  config: MCPServerConfig | null,
  preset: ConnectorPreset,
): { readonly isDocker: boolean; readonly activeTransport: ConnectorTransportKind; readonly dockerImage?: string } {
  if (isDockerCommand(config?.command)) {
    const img = extractDockerImageFromArgs(config?.args) ?? preset.dockerImage;
    return {
      isDocker: true,
      activeTransport: "docker",
      ...(img ? { dockerImage: img } : {}),
    };
  }
  const rawTransport = typeof config?.transport === "string" ? config.transport : undefined;
  if (rawTransport === "stdio") {
    return { isDocker: false, activeTransport: "stdio" };
  }
  if (config?.auth !== undefined && config.auth !== false) {
    return { isDocker: false, activeTransport: "oauth" };
  }
  return { isDocker: false, activeTransport: "streamable-http" };
}

function keyNamesOf(record: Readonly<Record<string, string>> | undefined): readonly string[] {
  if (!record) return [];
  return Object.keys(record).sort();
}

/**
 * Return the full curated Connector Gallery merged with live SQLite MCP server
 * state. Never includes raw env, header, or auth secret values.
 */
export function listConnectorGallery(
  db: ConnectorGalleryDb,
  opts: ConnectorGalleryOptions = {},
): readonly ConnectorGalleryItem[] {
  const rows = listMcpServers(db);
  const parsedRows = rows.map((row) => {
    let config: MCPServerConfig | null = null;
    try {
      config = parseMcpConfig(row);
    } catch {
      config = null;
    }
    return { row, config };
  });

  const cachedTools =
    rows.length > 0
      ? listCachedToolsForServers(
          db,
          rows.map((r) => r.server_id),
        )
      : [];
  const toolCountByServer = new Map<string, number>();
  for (const t of cachedTools) {
    toolCountByServer.set(t.server_id, (toolCountByServer.get(t.server_id) ?? 0) + 1);
  }

  const connectedNames = opts.connectedServerNames ?? new Set<string>();

  return CONNECTOR_PRESETS.map((preset): ConnectorGalleryItem => {
    const matched = matchServerForPreset(preset, parsedRows);
    if (!matched) {
      return {
        id: preset.id,
        name: preset.name,
        tagline: preset.tagline,
        description: preset.description,
        category: preset.category,
        transports: preset.transports,
        recommendedTransport: preset.recommendedTransport,
        ...(preset.dockerImage ? { dockerImage: preset.dockerImage } : {}),
        isDocker: preset.recommendedTransport === "docker",
        activeTransport: null,
        status: "not-configured",
        configuredServerId: null,
        configuredServerName: null,
        enabled: false,
        cachedToolCount: 0,
        lastCheckedAt: null,
        requiredEnv: preset.defaultDraft.requiredEnv,
        requiredHeaders: preset.defaultDraft.requiredHeaders,
        configuredEnvKeys: [],
        configuredHeaderKeys: [],
        oauthSupported: preset.defaultDraft.oauthSupported,
        defaultDraft: preset.defaultDraft,
        ...(preset.dockerDraft ? { dockerDraft: preset.dockerDraft } : {}),
        webhookEvents: preset.webhookEvents,
      };
    }

    const { row, config } = matched;
    const transportInfo = deriveActiveTransport(config, preset);
    const status = deriveStatus(row, connectedNames);

    return {
      id: preset.id,
      name: preset.name,
      tagline: preset.tagline,
      description: preset.description,
      category: preset.category,
      transports: preset.transports,
      recommendedTransport: preset.recommendedTransport,
      ...(transportInfo.dockerImage
        ? { dockerImage: transportInfo.dockerImage }
        : preset.dockerImage
          ? { dockerImage: preset.dockerImage }
          : {}),
      isDocker: transportInfo.isDocker,
      activeTransport: transportInfo.activeTransport,
      status,
      configuredServerId: row.server_id,
      configuredServerName: row.name,
      enabled: row.enabled !== 0,
      cachedToolCount: toolCountByServer.get(row.server_id) ?? 0,
      lastCheckedAt: row.last_checked_at,
      requiredEnv: preset.defaultDraft.requiredEnv,
      requiredHeaders: preset.defaultDraft.requiredHeaders,
      configuredEnvKeys: keyNamesOf(config?.env),
      configuredHeaderKeys: keyNamesOf(config?.headers),
      oauthSupported: preset.defaultDraft.oauthSupported,
      defaultDraft: preset.defaultDraft,
      ...(preset.dockerDraft ? { dockerDraft: preset.dockerDraft } : {}),
      webhookEvents: preset.webhookEvents,
    };
  });
}

/** Look up a single curated connector preset merged with live status by id. */
export function getConnectorGalleryItem(
  db: ConnectorGalleryDb,
  id: string,
  opts: ConnectorGalleryOptions = {},
): ConnectorGalleryItem | null {
  const needle = id.trim().toLowerCase();
  if (!needle) return null;
  return listConnectorGallery(db, opts).find((item) => item.id === needle) ?? null;
}

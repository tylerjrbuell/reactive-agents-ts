/**
 * Connector-agnostic live resource discovery for Cortex MCP servers.
 *
 * Single shared backend resource consumed by:
 * - `GET /api/connectors/:serverId/resources?kind=...&query=...` (`api/connectors.ts`)
 * - `TriggerBuilder` live searchable dropdowns (`ConnectorTriggerSection.svelte`)
 * - Cortex Chat `list_connector_resources` tool (`triggers-chat-tools.ts`)
 *
 * Inspects an enabled MCP server's live tool catalog (`listTools()`), NEVER
 * hardcoding per-connector HTTP networking. Combines declarative discovery
 * recipes for flagship connectors (Notion, Slack, GitHub, Linear) with a
 * universal auto-adapt fallback that safely invokes read-only `list_*` /
 * `search_*` / `get_*` / `query_*` tools on ANY custom MCP server.
 */
import { Effect } from "effect";
import { cleanupMcpTransport, makeMCPClient } from "@reactive-agents/tools";
import type { MCPServerConfig } from "@reactive-agents/runtime";
import {
  getMcpServer,
  listCachedToolsForServer,
  listMcpServers,
  parseMcpConfig,
  type McpServerRow,
} from "../db/mcp-queries.js";
import { CONNECTOR_PRESETS, type ConnectorGalleryDb } from "./connector-gallery.js";
import { toMcpConnectConfig } from "./mcp-connect-config.js";
import { scrubStimulusOutput } from "./stimulus/types.js";

/** Normalized dropdown resource item returned by discovery. */
export interface DiscoveredConnectorResource {
  readonly id: string;
  readonly label: string;
  readonly kind: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

/** Read-only MCP tool candidate that can be polled by `McpToolDeltaPoller`. */
export interface WatchableMcpTool {
  readonly toolName: string;
  readonly rawName: string;
  readonly description?: string;
  readonly resourceArgKey?: string;
  readonly defaultItemsPath?: string;
  readonly defaultItemIdPath?: string;
  readonly defaultUpdatedAtPath?: string;
}

/** Discovery outcome status. */
export type ResourceDiscoveryStatus =
  | "ok"
  | "disconnected"
  | "disabled"
  | "not-found"
  | "no-discovery-tools";

/** Result payload for `discoverConnectorResources`. */
export interface ConnectorResourcesResult {
  readonly ok: boolean;
  readonly status: ResourceDiscoveryStatus;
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

/** Live enabled connector summary for TriggerBuilder's 1-click picker. */
export interface EnabledConnectorSummary {
  readonly serverId: string;
  readonly name: string;
  readonly presetId: string | null;
  readonly tagline: string;
  readonly cachedToolCount: number;
  readonly status: "connected" | "available-lazy";
  readonly ready: true;
}

/** Minimal MCP tool descriptor returned by a live `listTools()` call. */
export interface LiveMcpToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
}

/** Injectable MCP session client for deterministic tests. */
export interface McpDiscoverySession {
  readonly listTools: () => Promise<readonly LiveMcpToolDescriptor[]>;
  readonly callTool: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  readonly close: () => Promise<void>;
}

/** Factory creating a live MCP discovery session from a saved `MCPServerConfig`. */
export type McpDiscoverySessionFactory = (config: MCPServerConfig) => Promise<McpDiscoverySession>;

export interface ConnectorResourceDiscoveryOptions {
  readonly sessionFactory?: McpDiscoverySessionFactory | undefined;
  readonly cacheTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

interface DiscoveryRecipe {
  readonly connectorKind: string;
  readonly resourceKind: string;
  readonly toolPatterns: readonly RegExp[];
  readonly defaultArgs: Readonly<Record<string, unknown>>;
  readonly itemsPaths: readonly string[];
  readonly idFields: readonly string[];
  readonly labelFields: readonly string[];
  readonly labelPrefix?: string;
  readonly metaFields?: readonly string[];
}

const DEFAULT_CACHE_TTL_MS = 60_000;
const MAX_FALLBACK_CALLS = 3;
const MAX_RESOURCES_PER_CALL = 100;

const READ_ONLY_TOOL_RE = /^(list|search|get|query|fetch|find|read|show|describe)[-_]/i;
const READ_ONLY_SUFFIX_RE = /[-_](list|search|query|get|read|channels|repos|repositories|databases|pages|teams|states|users|issues|projects)$/i;
const MUTATING_TOOL_RE = /\b(create|update|delete|remove|drop|post|send|write|put|patch|add|set|edit|append|archive|close|merge|exec|run|trigger|invite|kick|ban)\b/i;

/** Declarative discovery recipes for flagship connectors (zero per-connector HTTP code). */
const BUILTIN_RECIPES: readonly DiscoveryRecipe[] = [
  // Notion databases & pages
  {
    connectorKind: "notion",
    resourceKind: "database",
    toolPatterns: [/^(api[-_])?(post[-_])?search$/i, /notion[-_]?search/i, /list[-_]?databases/i, /search[-_]?databases/i],
    defaultArgs: { filter: { value: "database", property: "object" }, page_size: 30 },
    itemsPaths: ["results", "databases", "items", "data"],
    idFields: ["id", "database_id"],
    labelFields: ["title.0.plain_text", "title", "name", "url"],
    metaFields: ["url", "last_edited_time", "object"],
  },
  {
    connectorKind: "notion",
    resourceKind: "page",
    toolPatterns: [/^(api[-_])?(post[-_])?search$/i, /notion[-_]?search/i, /list[-_]?pages/i, /search[-_]?pages/i],
    defaultArgs: { filter: { value: "page", property: "object" }, page_size: 30 },
    itemsPaths: ["results", "pages", "items", "data"],
    idFields: ["id", "page_id"],
    labelFields: ["properties.title.title.0.plain_text", "properties.Name.title.0.plain_text", "title", "name", "url"],
    metaFields: ["url", "last_edited_time", "object"],
  },
  // Slack channels & users
  {
    connectorKind: "slack",
    resourceKind: "channel",
    toolPatterns: [/slack[-_]?list[-_]?channels/i, /list[-_]?channels/i, /conversations[-_]?list/i],
    defaultArgs: { limit: 50 },
    itemsPaths: ["channels", "results", "items", "data"],
    idFields: ["id", "channel_id"],
    labelFields: ["name", "title", "id"],
    labelPrefix: "#",
    metaFields: ["is_private", "num_members", "topic.value"],
  },
  {
    connectorKind: "slack",
    resourceKind: "user",
    toolPatterns: [/slack[-_]?get[-_]?users/i, /list[-_]?users/i, /users[-_]?list/i],
    defaultArgs: { limit: 50 },
    itemsPaths: ["members", "users", "results", "items", "data"],
    idFields: ["id", "user_id"],
    labelFields: ["real_name", "profile.display_name", "name", "id"],
    labelPrefix: "@",
    metaFields: ["name", "is_bot"],
  },
  // GitHub repositories & labels
  {
    connectorKind: "github",
    resourceKind: "repository",
    toolPatterns: [/list[-_]?repos(itories)?/i, /search[-_]?repos(itories)?/i, /get[-_]?user[-_]?repos/i],
    defaultArgs: { per_page: 30 },
    itemsPaths: ["items", "repositories", "repos", "results", "data"],
    idFields: ["full_name", "id", "name"],
    labelFields: ["full_name", "name"],
    metaFields: ["private", "default_branch", "html_url", "updated_at"],
  },
  {
    connectorKind: "github",
    resourceKind: "label",
    toolPatterns: [/list[-_]?labels/i],
    defaultArgs: { per_page: 50 },
    itemsPaths: ["labels", "items", "results", "data"],
    idFields: ["name", "id"],
    labelFields: ["name", "description"],
    metaFields: ["color", "description"],
  },
  // Linear teams & workflow states
  {
    connectorKind: "linear",
    resourceKind: "team",
    toolPatterns: [/list[-_]?teams/i, /linear[-_]?list[-_]?teams/i, /get[-_]?teams/i],
    defaultArgs: {},
    itemsPaths: ["teams", "nodes", "data.teams.nodes", "results", "items"],
    idFields: ["id", "key"],
    labelFields: ["name", "key"],
    metaFields: ["key", "description"],
  },
  {
    connectorKind: "linear",
    resourceKind: "state",
    toolPatterns: [/list[-_]?workflow[-_]?states/i, /list[-_]?issue[-_]?status(es)?/i, /list[-_]?states/i],
    defaultArgs: {},
    itemsPaths: ["states", "nodes", "results", "items", "data"],
    idFields: ["id", "name"],
    labelFields: ["name", "type"],
    metaFields: ["type", "color"],
  },
];

interface CacheEntry {
  readonly result: ConnectorResourcesResult;
  readonly expiresAt: number;
}

const discoveryCache = new Map<string, CacheEntry>();

/** Clear cached discovery entries (useful in tests or after server config edits). */
export function clearConnectorResourceCache(serverId?: string): void {
  if (serverId) {
    discoveryCache.delete(serverId);
  } else {
    discoveryCache.clear();
  }
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function resolvePath(obj: unknown, pathStr: string): unknown {
  if (!pathStr) return obj;
  const parts = pathStr.split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      cur = (cur as Record<string, unknown>)[part];
    }
  }
  return cur;
}

function asNonEmptyString(v: unknown): string | undefined {
  if (typeof v === "string") {
    const t = v.trim();
    return t.length > 0 ? t : undefined;
  }
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
}

function parseMaybeJsonPayload(raw: unknown): unknown {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed) as unknown;
      } catch {
        return raw;
      }
    }
    return raw;
  }
  if (isPlainRecord(raw) && Array.isArray(raw.content)) {
    const textPart = raw.content.find(
      (c): c is { text: string } => isPlainRecord(c) && typeof c.text === "string",
    );
    if (textPart) return parseMaybeJsonPayload(textPart.text);
  }
  return raw;
}

function extractRecordsArray(
  payload: unknown,
  candidatePaths: readonly string[],
): readonly Record<string, unknown>[] {
  const parsed = parseMaybeJsonPayload(payload);
  if (Array.isArray(parsed)) {
    return parsed.filter(isPlainRecord);
  }
  if (!isPlainRecord(parsed)) return [];

  for (const p of candidatePaths) {
    const val = resolvePath(parsed, p);
    if (Array.isArray(val)) {
      return val.filter(isPlainRecord);
    }
  }
  // Universal fallback: first array of objects in top-level keys
  for (const val of Object.values(parsed)) {
    if (Array.isArray(val) && val.some(isPlainRecord)) {
      return val.filter(isPlainRecord);
    }
  }
  return [];
}

function normalizeItems(
  records: readonly Record<string, unknown>[],
  opts: {
    readonly kind: string;
    readonly idFields: readonly string[];
    readonly labelFields: readonly string[];
    readonly labelPrefix?: string;
    readonly metaFields?: readonly string[];
  },
): DiscoveredConnectorResource[] {
  const out: DiscoveredConnectorResource[] = [];
  const seen = new Set<string>();

  for (const rec of records.slice(0, MAX_RESOURCES_PER_CALL)) {
    let id: string | undefined;
    for (const f of opts.idFields) {
      id = asNonEmptyString(resolvePath(rec, f));
      if (id) break;
    }
    let label: string | undefined;
    for (const f of opts.labelFields) {
      label = asNonEmptyString(resolvePath(rec, f));
      if (label) break;
    }
    const resolvedId = id ?? label;
    if (!resolvedId) continue;
    const dedupeKey = `${opts.kind}::${resolvedId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const baseLabel = label ?? resolvedId;
    const finalLabel =
      opts.labelPrefix && !baseLabel.startsWith(opts.labelPrefix)
        ? `${opts.labelPrefix}${baseLabel}`
        : baseLabel;

    let meta: Record<string, unknown> | undefined;
    if (opts.metaFields && opts.metaFields.length > 0) {
      const m: Record<string, unknown> = {};
      for (const mf of opts.metaFields) {
        const mv = resolvePath(rec, mf);
        if (mv !== undefined && mv !== null && mv !== "") m[mf] = mv;
      }
      if (Object.keys(m).length > 0) meta = scrubStimulusOutput(m);
    }

    out.push({
      id: resolvedId,
      label: finalLabel,
      kind: opts.kind,
      ...(meta ? { meta } : {}),
    });
  }
  return out;
}

function stripServerPrefix(toolName: string, serverName: string): string {
  const prefix = `${serverName}/`;
  return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
}

function inferConnectorKind(row: McpServerRow, config: MCPServerConfig | null): string {
  const hay = [
    row.name,
    typeof config?.endpoint === "string" ? config.endpoint : "",
    typeof config?.command === "string" ? config.command : "",
    ...(Array.isArray(config?.args)
      ? config.args.filter((a): a is string => typeof a === "string")
      : []),
  ]
    .join(" ")
    .toLowerCase();

  for (const preset of CONNECTOR_PRESETS) {
    if (preset.matchHints.some((h) => hay.includes(h.toLowerCase()))) {
      return preset.id;
    }
  }
  return "custom";
}

function requiredParamsOf(schema: Readonly<Record<string, unknown>> | undefined): readonly string[] {
  if (!schema || !Array.isArray(schema.required)) return [];
  return schema.required.filter((k): k is string => typeof k === "string" && k.trim().length > 0);
}

function inferResourceArgKey(schema: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!schema || !isPlainRecord(schema.properties)) return undefined;
  const keys = Object.keys(schema.properties);
  const preferred = [
    "database_id",
    "databaseId",
    "channel_id",
    "channelId",
    "channel",
    "repo",
    "repository",
    "team_id",
    "teamId",
    "project_id",
    "projectId",
    "page_id",
    "pageId",
    "board_id",
    "id",
    "query",
  ];
  for (const p of preferred) {
    if (keys.includes(p)) return p;
  }
  return keys[0];
}

function isReadOnlyTool(rawName: string): boolean {
  if (MUTATING_TOOL_RE.test(rawName)) return false;
  return READ_ONLY_TOOL_RE.test(rawName) || READ_ONLY_SUFFIX_RE.test(rawName);
}

function inferKindFromToolName(rawName: string): string {
  const cleaned = rawName
    .replace(/^(list|search|get|query|fetch|find|read|show|describe)[-_]/i, "")
    .replace(/[-_](list|search|query|all)$/i, "")
    .replace(/s$/i, "")
    .trim()
    .toLowerCase();
  return cleaned || "resource";
}

function toWatchableTools(
  serverName: string,
  tools: readonly LiveMcpToolDescriptor[],
): readonly WatchableMcpTool[] {
  const out: WatchableMcpTool[] = [];
  for (const t of tools) {
    const rawName = stripServerPrefix(t.name, serverName);
    if (!isReadOnlyTool(rawName)) continue;
    const resourceArgKey = inferResourceArgKey(t.inputSchema);
    out.push({
      toolName: `${serverName}/${rawName}`,
      rawName,
      ...(t.description ? { description: t.description } : {}),
      ...(resourceArgKey ? { resourceArgKey } : {}),
      defaultItemIdPath: "id",
      defaultUpdatedAtPath: /notion/i.test(rawName)
        ? "last_edited_time"
        : /slack|message/i.test(rawName)
          ? "ts"
          : /linear/i.test(rawName)
            ? "updatedAt"
            : "updated_at",
    });
  }
  return out;
}

/** Default live MCP session factory backed by `@reactive-agents/tools` `makeMCPClient`. */
export const defaultMcpDiscoverySessionFactory: McpDiscoverySessionFactory = async (
  config: MCPServerConfig,
): Promise<McpDiscoverySession> => {
  const client = await Effect.runPromise(makeMCPClient);
  const connected = await Effect.runPromise(client.connect(toMcpConnectConfig(config)));
  const schemas = connected.toolSchemas ?? [];
  const tools: LiveMcpToolDescriptor[] = connected.tools.map((name, i) => ({
    name,
    ...(schemas[i]?.description ? { description: schemas[i]!.description } : {}),
    ...(schemas[i]?.inputSchema ? { inputSchema: schemas[i]!.inputSchema } : {}),
  }));

  return {
    listTools: async () => tools,
    callTool: async (toolName, args) =>
      Effect.runPromise(client.callTool(connected.name, toolName, args)),
    close: async () => {
      try {
        await Effect.runPromise(client.disconnect(connected.name));
      } catch {
        cleanupMcpTransport(connected.name);
      }
    },
  };
};

/** Resolve an MCP server row by exact `server_id` or case-insensitive `name`. */
export function resolveMcpServerRow(
  db: ConnectorGalleryDb,
  serverIdOrName: string,
): McpServerRow | null {
  const needle = serverIdOrName.trim();
  if (!needle) return null;
  const byId = getMcpServer(db, needle);
  if (byId) return byId;
  const lower = needle.toLowerCase();
  const all = listMcpServers(db);
  return all.find((r) => r.name.trim().toLowerCase() === lower) ?? null;
}

/**
 * List ALL enabled MCP connectors (curated gallery + custom MCP servers) ready
 * for 1-click trigger creation in `TriggerBuilder`.
 */
export function listEnabledConnectorSummaries(
  db: ConnectorGalleryDb,
): readonly EnabledConnectorSummary[] {
  const rows = listMcpServers(db).filter((r) => r.enabled !== 0);
  return rows.map((row) => {
    let config: MCPServerConfig | null = null;
    try {
      config = parseMcpConfig(row);
    } catch {
      config = null;
    }
    const kind = inferConnectorKind(row, config);
    const preset = CONNECTOR_PRESETS.find((p) => p.id === kind) ?? null;
    const cachedTools = listCachedToolsForServer(db, row.server_id);
    return {
      serverId: row.server_id,
      name: row.name,
      presetId: preset?.id ?? null,
      tagline: preset?.tagline ?? "Custom MCP server",
      cachedToolCount: cachedTools.length,
      status: row.last_status === "ok" ? "connected" : "available-lazy",
      ready: true,
    };
  });
}

function filterResources(
  resources: readonly DiscoveredConnectorResource[],
  kind?: string,
  query?: string,
): readonly DiscoveredConnectorResource[] {
  const k = kind?.trim().toLowerCase();
  const q = query?.trim().toLowerCase();
  return resources.filter((r) => {
    if (k && r.kind.toLowerCase() !== k) return false;
    if (!q) return true;
    return r.label.toLowerCase().includes(q) || r.id.toLowerCase().includes(q) || r.kind.toLowerCase().includes(q);
  });
}

/**
 * Discover live resources and watchable read-only tools for an enabled MCP
 * connector. Caches full results per server for 60s (bypassable with `refresh`).
 */
export const discoverConnectorResources = (
  db: ConnectorGalleryDb,
  params: {
    readonly serverIdOrName: string;
    readonly kind?: string | undefined;
    readonly query?: string | undefined;
    readonly refresh?: boolean | undefined;
  },
  opts: ConnectorResourceDiscoveryOptions = {},
): Effect.Effect<ConnectorResourcesResult, never> =>
  Effect.promise(async (): Promise<ConnectorResourcesResult> => {
    const now = opts.now ?? (() => Date.now());
    const ttlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    const row = resolveMcpServerRow(db, params.serverIdOrName);

    if (!row) {
      return {
        ok: false,
        status: "not-found",
        serverId: params.serverIdOrName,
        serverName: params.serverIdOrName,
        connectorKind: "custom",
        cached: false,
        fetchedAt: now(),
        resources: [],
        kinds: [],
        watchableTools: [],
        message: `MCP connector "${params.serverIdOrName}" was not found.`,
      };
    }

    let config: MCPServerConfig | null = null;
    try {
      config = parseMcpConfig(row);
    } catch {
      config = null;
    }
    const connectorKind = inferConnectorKind(row, config);

    if (row.enabled === 0) {
      return {
        ok: false,
        status: "disabled",
        serverId: row.server_id,
        serverName: row.name,
        connectorKind,
        cached: false,
        fetchedAt: now(),
        resources: [],
        kinds: [],
        watchableTools: [],
        message: `Connector "${row.name}" is disabled. Enable it in Lab → Tools before creating triggers.`,
      };
    }

    if (!config) {
      return {
        ok: false,
        status: "disconnected",
        serverId: row.server_id,
        serverName: row.name,
        connectorKind,
        cached: false,
        fetchedAt: now(),
        resources: [],
        kinds: [],
        watchableTools: [],
        message: `Connector "${row.name}" has an invalid saved MCP configuration.`,
      };
    }

    // Serve from 60s TTL cache unless `?refresh=1`
    if (!params.refresh) {
      const hit = discoveryCache.get(row.server_id);
      if (hit && hit.expiresAt > now()) {
        return {
          ...hit.result,
          cached: true,
          resources: filterResources(hit.result.resources, params.kind, params.query),
        };
      }
    }

    const factory = opts.sessionFactory ?? defaultMcpDiscoverySessionFactory;
    let session: McpDiscoverySession | null = null;

    try {
      session = await factory(config);
      const liveTools = await session.listTools();
      const watchableTools = toWatchableTools(row.name, liveTools);
      const discovered: DiscoveredConnectorResource[] = [];

      // 1. Try declarative built-in recipes matching this connector's live tools
      const matchingRecipes = BUILTIN_RECIPES.filter((r) => r.connectorKind === connectorKind);
      let invokedCount = 0;

      for (const recipe of matchingRecipes) {
        const matchedTool = liveTools.find((t) => {
          const raw = stripServerPrefix(t.name, row.name);
          return recipe.toolPatterns.some((pat) => pat.test(raw));
        });
        if (!matchedTool) continue;
        const rawToolName = stripServerPrefix(matchedTool.name, row.name);
        try {
          const rawRes = await session.callTool(rawToolName, { ...recipe.defaultArgs });
          invokedCount += 1;
          const records = extractRecordsArray(rawRes, recipe.itemsPaths);
          discovered.push(
            ...normalizeItems(records, {
              kind: recipe.resourceKind,
              idFields: recipe.idFields,
              labelFields: recipe.labelFields,
              ...(recipe.labelPrefix ? { labelPrefix: recipe.labelPrefix } : {}),
              ...(recipe.metaFields ? { metaFields: recipe.metaFields } : {}),
            }),
          );
        } catch {
          // Individual recipe tool failure degrades gracefully to other recipes / fallback
        }
      }

      // 2. Universal auto-adapt fallback for custom MCP servers (or when recipes yielded nothing)
      if (discovered.length === 0) {
        const zeroArgReadTools = liveTools.filter((t) => {
          const raw = stripServerPrefix(t.name, row.name);
          if (!isReadOnlyTool(raw)) return false;
          return requiredParamsOf(t.inputSchema).length === 0;
        });

        for (const candidate of zeroArgReadTools.slice(0, MAX_FALLBACK_CALLS)) {
          const rawToolName = stripServerPrefix(candidate.name, row.name);
          try {
            const rawRes = await session.callTool(rawToolName, {});
            invokedCount += 1;
            const records = extractRecordsArray(rawRes, [
              "items",
              "results",
              "data",
              "nodes",
              "records",
              "entries",
              "list",
            ]);
            discovered.push(
              ...normalizeItems(records, {
                kind: inferKindFromToolName(rawToolName),
                idFields: ["id", "key", "slug", "full_name", "name", "uri", "url"],
                labelFields: ["name", "title", "label", "full_name", "key", "id"],
                metaFields: ["updated_at", "updatedAt", "last_edited_time", "url", "description"],
              }),
            );
          } catch {
            // Skip failing auto-discovered tool safely
          }
        }
      }

      const kinds = [...new Set(discovered.map((r) => r.kind))];
      const fetchedAt = now();
      const status: ResourceDiscoveryStatus =
        invokedCount === 0 && watchableTools.length === 0 ? "no-discovery-tools" : "ok";

      const fullResult: ConnectorResourcesResult = {
        ok: true,
        status,
        serverId: row.server_id,
        serverName: row.name,
        connectorKind,
        cached: false,
        fetchedAt,
        resources: discovered,
        kinds,
        watchableTools,
        ...(status === "no-discovery-tools"
          ? { message: `Connected to "${row.name}", but no read-only discovery tools were advertised.` }
          : {}),
      };

      discoveryCache.set(row.server_id, {
        result: fullResult,
        expiresAt: fetchedAt + ttlMs,
      });

      return {
        ...fullResult,
        resources: filterResources(fullResult.resources, params.kind, params.query),
      };
    } catch (err) {
      // Graceful degradation: surface cached watchable tools if available
      const cachedRows = listCachedToolsForServer(db, row.server_id);
      const fallbackTools = toWatchableTools(
        row.name,
        cachedRows.map((c) => ({
          name: c.tool_name,
          ...(c.description ? { description: c.description } : {}),
        })),
      );
      return {
        ok: false,
        status: "disconnected",
        serverId: row.server_id,
        serverName: row.name,
        connectorKind,
        cached: false,
        fetchedAt: now(),
        resources: [],
        kinds: [],
        watchableTools: fallbackTools,
        message: `Could not reach connector "${row.name}": ${scrubStimulusOutput(String(err))}`,
      };
    } finally {
      if (session) {
        try {
          await session.close();
        } catch {
          /* ignore close errors */
        }
      }
    }
  });

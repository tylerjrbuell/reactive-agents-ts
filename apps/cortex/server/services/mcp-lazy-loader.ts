/**
 * Lightweight MCP server catalog and on-demand session loader for Cortex's `auto`/`read-only`
 * postures: exposes `load_mcp_server` and registers unloaded servers for 1-hop lazy hydration.
 */
import { Effect, Ref, Schema } from "effect";
import {
  ToolService,
  currentDiscoveredToolsStore,
  defineTool,
  pickMCPToolAnnotations,
  type AvailableLazyServer,
  type DefinedTool,
} from "@reactive-agents/tools";
import { errorMessage } from "@reactive-agents/core";
import type { ToolPosture } from "./tool-posture.js";
import { getChatTurns, type ChatTurnRow } from "../db/chat-queries.js";
import { heldToolCalls, type HeldToolCall } from "./chat-paused-leg.js";
import {
  getMcpServer, listCachedToolsForServer, listCachedToolsForServers,
  listMcpServers, parseMcpConfig, replaceMcpCachedTools, type McpServerRow,
} from "../db/mcp-queries.js";
import { toMcpConnectConfig, type McpConnectConfig } from "./mcp-connect-config.js";
import { authRequiredLine, isMcpAuthRequired } from "./mcp-auth-required.js";
import { scrubMcpError } from "./mcp-probe.js";

/** Result of attempting to connect a lazy MCP server into the live running ToolService. */
export type HydrateMcpServerResult =
  | { readonly ok: true; readonly serverName: string; readonly tools: readonly string[] }
  | { readonly ok: false; readonly error: string; readonly authRequired?: boolean };

/** Optional live mid-run hydration tracking state for one chat session. */
export interface LazyMcpLiveStatus {
  readonly mountedServerIds: ReadonlySet<string>;
  readonly pendingServerIds: ReadonlySet<string>;
  readonly failedServers: ReadonlyMap<string, string>;
  readonly connectedServerNames?: ReadonlySet<string>;
}

/**
 * Connect config for one registered server: the shared `toMcpConnectConfig` result plus the
 * read-only, risk and trust hints. `undefined` when no transport can be inferred. Used by both
 * the explicit connect (`hydrateMcpServerLive`) and the lazy registration, so they never drift.
 */
function buildServerConnectConfig(
  cfg: ReturnType<typeof parseMcpConfig>,
): (McpConnectConfig & { readonly userInstalled?: boolean }) | undefined {
  const connectCfg = toMcpConnectConfig(cfg);
  if (connectCfg.transport === undefined) return undefined;
  return {
    ...connectCfg,
    userInstalled: true,
    ...(cfg.readOnly !== undefined ? { readOnly: cfg.readOnly } : {}),
    ...(cfg.defaultRiskLevel !== undefined ? { defaultRiskLevel: cfg.defaultRiskLevel } : {}),
    ...(cfg.trustAnnotations !== undefined ? { trustAnnotations: cfg.trustAnnotations } : {}),
    ...(cfg.trustMode !== undefined ? { trustMode: cfg.trustMode } : {}),
  };
}

/**
 * Register every enabled, not-yet-connected MCP server with the running agent's `ToolService`
 * (`registerLazyMCPServer`) so a cold `<server>/<tool>` call connects it in one hop, without a
 * prior `load_mcp_server`. Only `auto` / `read-only` postures register (the `explicit` posture
 * connects exactly the selected servers). Registration is the framework's auto-connect allowlist.
 *
 * Never throws: a missing `registerLazyMCPServer`, a failing registration or a disposed runtime
 * skips that server. Returns the names of the servers actually registered; the caller disconnects
 * them when the session ends (a never-connected name is a no-op there).
 */
export async function registerLazyMcpServersLive(
  db: LazyMcpDb,
  posture: ToolPosture,
  loadedServerIds: ReadonlySet<string>,
  runOnRuntime: <A, E>(eff: Effect.Effect<A, E, unknown>) => Promise<A>,
): Promise<string[]> {
  if (posture === "explicit") return [];
  const registered: string[] = [];
  for (const row of listMcpServers(db)) {
    if (row.enabled === 0 || loadedServerIds.has(row.server_id)) continue;
    try {
      const cfg = parseMcpConfig(row);
      const serverConnectCfg = buildServerConnectConfig(cfg);
      if (serverConnectCfg === undefined) continue;
      const didRegister = await runOnRuntime(
        Effect.flatMap(ToolService, (ts) =>
          ts.registerLazyMCPServer
            ? ts.registerLazyMCPServer(serverConnectCfg).pipe(Effect.as(true))
            : Effect.succeed(false),
        ).pipe(Effect.catchAllDefect(() => Effect.succeed(false))),
      );
      if (didRegister) registered.push(cfg.name);
    } catch {
      // Best effort: lazy registration only adds a 1-hop convenience; `load_mcp_server` still works.
    }
  }
  return registered;
}

/**
 * Connect one registered MCP server directly into a running agent's `ToolService`
 * using the same `toMcpConnectConfig` path as the rest of Cortex.
 */
export async function hydrateMcpServerLive(
  db: LazyMcpDb,
  serverId: string,
  runOnRuntime: <A, E>(eff: Effect.Effect<A, E, unknown>) => Promise<A>,
): Promise<HydrateMcpServerResult> {
  const row = getMcpServer(db, serverId);
  if (!row || row.enabled === 0) {
    return { ok: false, error: `MCP server "${serverId}" was not found or is disabled.` };
  }
  const cfg = parseMcpConfig(row);
  const serverConnectCfg = buildServerConnectConfig(cfg);
  if (serverConnectCfg === undefined) {
    return { ok: false, error: `MCP server "${cfg.name}": cannot infer transport.` };
  }
  try {
    const server = await runOnRuntime(
      Effect.flatMap(ToolService, (ts) => ts.connectMCPServer(serverConnectCfg)),
    );
    if (Array.isArray(server.toolSchemas) && server.toolSchemas.length > 0) {
      replaceMcpCachedTools(
        db,
        serverId,
        server.toolSchemas.map((schema) => {
          const annotations = pickMCPToolAnnotations(schema.annotations);
          return {
            toolName: `${server.name}/${schema.name}`,
            ...(schema.description ? { description: schema.description } : {}),
            ...(schema.inputSchema ? { inputSchema: schema.inputSchema } : {}),
            ...(annotations !== undefined ? { annotations } : {}),
          };
        }),
      );
    }
    return { ok: true, serverName: server.name, tools: server.tools };
  } catch (err) {
    const authRequired = isMcpAuthRequired(err);
    const error = authRequired ? authRequiredLine(scrubMcpError(err, cfg)) : scrubMcpError(err, cfg) || errorMessage(err);
    return { ok: false, error, ...(authRequired ? { authRequired: true } : {}) };
  }
}

/** Create per-session live hydration tracking sets and status updater. */
export function makeLazyMcpLiveTracker(initialMountedIds: readonly string[]): {
  readonly status: LazyMcpLiveStatus;
  readonly mounted: Set<string>;
  readonly pending: Set<string>;
  readonly failed: Map<string, string>;
  readonly connectedNames: Set<string>;
  readonly onStatus: (serverId: string, status: "pending" | "mounted" | "failed", error?: string) => void;
} {
  const mounted = new Set<string>(initialMountedIds);
  const pending = new Set<string>();
  const failed = new Map<string, string>();
  const connectedNames = new Set<string>();
  const onStatus = (serverId: string, next: "pending" | "mounted" | "failed", error?: string): void => {
    if (next === "pending") {
      pending.add(serverId);
      failed.delete(serverId);
    } else if (next === "mounted") {
      pending.delete(serverId);
      failed.delete(serverId);
      mounted.add(serverId);
    } else {
      pending.delete(serverId);
      failed.set(serverId, error ?? "connection failed");
    }
  };
  return {
    status: { mountedServerIds: mounted, pendingServerIds: pending, failedServers: failed, connectedServerNames: connectedNames },
    mounted, pending, failed, connectedNames, onStatus,
  };
}

const SAMPLE_TOOLS_LIMIT = 12;
const CATALOG_DISPLAY_TOOLS_LIMIT = 4;
const ONE_HOP_AUTO_DISCLOSE_LIMIT = 6;

function normalizeMcpToolNames(serverName: string, names: readonly string[]): string[] {
  return names.slice(0, SAMPLE_TOOLS_LIMIT).map((t) => (t.includes("/") ? t : `${serverName}/${t}`));
}

function formatMcpNextStepGuidance(
  serverName: string,
  sampleTools: readonly string[],
  totalCount: number,
  state: "connected" | "already-loaded",
  discoverTools = true,
): string {
  const unit = totalCount === 1 ? "tool" : "tools";
  const prefix =
    state === "connected"
      ? `MCP server "${serverName}" is now connected and ready (${totalCount} ${unit})`
      : `MCP server "${serverName}" is already loaded for this session (${totalCount} ${unit})`;
  if (sampleTools.length === 0) {
    return discoverTools
      ? `${prefix}. Call discover-tools({ query: "${serverName}" }) once if you need its tools — do NOT call ${LOAD_MCP_SERVER_TOOL_NAME} again.`
      : `${prefix}. Its tools are on your tool list now: call them by name (${serverName}/<tool>) on the next step — do NOT call ${LOAD_MCP_SERVER_TOOL_NAME} again.`;
  }
  const listed = `${sampleTools.join(", ")}${totalCount > sampleTools.length ? ", …" : ""}`;
  if (!discoverTools) {
    return `${prefix}: ${listed}. Call ${sampleTools[0]} directly (it is on your tool list now) — do NOT call ${LOAD_MCP_SERVER_TOOL_NAME} again.`;
  }
  const discoverSample = JSON.stringify(sampleTools.slice(0, 4));
  return `${prefix}: ${listed}. Call ${sampleTools[0]} directly, or call discover-tools({ names: ${discoverSample} }) once if you need its parameters — do NOT call ${LOAD_MCP_SERVER_TOOL_NAME} again.`;
}

type LazyMcpDb = Parameters<typeof getChatTurns>[0];

/** Tool name used in `auto` / `read-only` chat sessions to connect one MCP server on demand. */
export const LOAD_MCP_SERVER_TOOL_NAME = "load_mcp_server";

/** Lightweight catalog row for one registered MCP server (no connection, no full schemas). */
export interface McpServerCatalogEntry {
  readonly serverId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly toolCount: number;
  readonly description: string;
  readonly summary: string;
  readonly sampleTools: readonly string[];
  readonly lastStatus: string | null;
}

/** Compact summary of currently connected/active MCP servers and tools. */
export interface ConnectedMcpSummary {
  readonly servers: number;
  readonly tools: number;
}

function stripServerPrefix(toolName: string): string {
  const slash = toolName.indexOf("/");
  return slash > 0 ? toolName.slice(slash + 1) : toolName;
}

/**
 * Build a lightweight catalog of saved MCP servers and their cached tool counts,
 * sample tool names, and compact summary. Never opens an MCP connection or
 * deserializes input JSON Schemas.
 */
export function buildMcpServerCatalog(db: LazyMcpDb): McpServerCatalogEntry[] {
  const servers = listMcpServers(db);
  if (servers.length === 0) return [];
  const cached = listCachedToolsForServers(
    db,
    servers.map((s) => s.server_id),
  );
  const byServer = new Map<string, Array<{ name: string; desc: string }>>();
  for (const row of cached) {
    const list = byServer.get(row.server_id) ?? [];
    list.push({ name: stripServerPrefix(row.tool_name), desc: (row.description ?? "").trim() });
    byServer.set(row.server_id, list);
  }
  return servers.map((s) => {
    const rows = byServer.get(s.server_id) ?? [];
    const toolCount = rows.length;
    const sampleTools = rows.slice(0, SAMPLE_TOOLS_LIMIT).map((r) => r.name);
    const summaryParts = rows
      .map((r) => r.desc)
      .filter((d) => d.length > 0)
      .slice(0, 3)
      .map((d) => d.slice(0, 60));
    const summary = summaryParts.join("; ");
    return {
      serverId: s.server_id,
      name: s.name,
      enabled: s.enabled !== 0,
      toolCount,
      description: `${s.name} MCP server (${toolCount} cached ${toolCount === 1 ? "tool" : "tools"})`,
      summary,
      sampleTools,
      lastStatus: s.last_status,
    };
  });
}

/**
 * Return unloaded enabled MCP servers in the {@link AvailableLazyServer} shape
 * for `discover-tools` hints. Disabled servers and servers whose IDs appear in
 * `loadedServerIds` are excluded so the hint never points at a connected or
 * disabled server.
 */
export function availableLazyServers(
  db: LazyMcpDb,
  loadedServerIds: ReadonlySet<string> = new Set(),
  statusOpts?: {
    readonly pendingServerIds?: ReadonlySet<string> | undefined;
    readonly failedServers?: ReadonlyMap<string, string> | undefined;
  },
): ReadonlyArray<AvailableLazyServer> {
  return buildMcpServerCatalog(db)
    .filter((s) => s.enabled && !loadedServerIds.has(s.serverId))
    .map((s) => {
      const error = statusOpts?.failedServers?.get(s.serverId);
      const pending = statusOpts?.pendingServerIds?.has(s.serverId) === true;
      return {
        name: s.name,
        toolCount: s.toolCount,
        loadToolName: LOAD_MCP_SERVER_TOOL_NAME,
        loadToolParam: "server",
        ...(s.summary.length > 0 ? { summary: s.summary } : {}),
        ...(s.sampleTools.length > 0 ? { sampleTools: s.sampleTools } : {}),
        ...(pending
          ? { status: "pending" as const }
          : error !== undefined
            ? { status: "failed" as const, error }
            : {}),
      };
    });
}

/**
 * The system-prompt line naming every enabled MCP server, or `undefined` when none is enabled.
 *
 * By default it omits loaded status and tool counts so durable-run resume never hits
 * `DurableConfigMismatchError` if a server loads or its tool cache refreshes mid-run.
 * Pass `includeCapabilities: true` to render compact 1-line capability entries
 * (e.g. `context7 (2 tools: query-docs, resolve-library-id)`).
 */
export function formatMcpCatalogSystemLine(
  db: LazyMcpDb,
  opts?: {
    readonly liveHydration?: boolean | undefined;
    readonly toolDiscovery?: boolean | undefined;
    readonly includeCapabilities?: boolean | undefined;
  },
): string | undefined {
  const discoverTools = opts?.toolDiscovery !== false;
  const timing = opts?.liveHydration
    ? discoverTools
      ? "it connects live and its tools become searchable via discover-tools on the next step."
      : "it connects live and its tools become callable by name on the next step."
    : "its tools become available on the next turn.";
  if (opts?.includeCapabilities === true) {
    const available = buildMcpServerCatalog(db).filter((s) => s.enabled);
    if (available.length === 0) return undefined;
    const list = available
      .map((s) => {
        const preview = s.sampleTools.slice(0, CATALOG_DISPLAY_TOOLS_LIMIT).join(", ");
        const unit = s.toolCount === 1 ? "tool" : "tools";
        return preview.length > 0
          ? `${s.name} (${s.toolCount} ${unit}: ${preview})`
          : `${s.name} (${s.toolCount} ${unit})`;
      })
      .join(", ");
    return (
      `MCP servers: ${list}. When the task needs a server whose tools are not on your tool list` +
      `${discoverTools ? " or found by discover-tools" : ""}, call ${LOAD_MCP_SERVER_TOOL_NAME} with its name; ${timing}`
    );
  }
  const names = listMcpServers(db).filter((s) => s.enabled !== 0).map((s) => s.name);
  if (names.length === 0) return undefined;
  return (
    `MCP servers: ${names.join(", ")}. When the task needs a server whose tools are not on your tool list` +
    `${discoverTools ? " or found by discover-tools" : ""}, call ${LOAD_MCP_SERVER_TOOL_NAME} with its name; ${timing}`
  );
}

const MIN_FUZZY_SLUG_LEN = 3;
const MCP_SUFFIX_RE = /(?:[-_\s]+mcp(?:[-_\s]+server)?|[-_\s]+server)+$/i;
const ALIAS_SUFFIXES = ["-mcp", "_mcp", " mcp", "-mcp-server", "_mcp_server", "-server", "_server"] as const;

function normalizeMcpSlug(value: string): string {
  return value.trim().toLowerCase().replace(MCP_SUFFIX_RE, "").replace(/[^a-z0-9]+/g, "");
}

/** Resolve any registered MCP server by `server_id`, lowercase `name`, normalized slug, or unique prefix/substring. */
export function findRegisteredMcpServer(db: LazyMcpDb, ref: string): McpServerRow | null {
  const needle = ref.trim();
  if (!needle) return null;
  const servers = listMcpServers(db);
  const lower = needle.toLowerCase();
  const exact = servers.find((s) => s.server_id === needle) ?? servers.find((s) => s.name.toLowerCase() === lower);
  if (exact) return exact;

  const slug = normalizeMcpSlug(needle);
  if (!slug) return null;
  const indexed = servers.map((row) => ({ row, nameSlug: normalizeMcpSlug(row.name), idSlug: normalizeMcpSlug(row.server_id) }));
  const slugHits = indexed.filter((e) => e.nameSlug === slug || e.idSlug === slug);
  if (slugHits.length === 1) return slugHits[0]!.row;
  if (slugHits.length > 1) {
    const enabledHits = slugHits.filter((e) => e.row.enabled !== 0);
    return enabledHits.length === 1 ? enabledHits[0]!.row : null;
  }
  if (slug.length < MIN_FUZZY_SLUG_LEN) return null;

  const prefixHits = indexed.filter((e) => e.nameSlug.length >= MIN_FUZZY_SLUG_LEN && (e.nameSlug.startsWith(slug) || slug.startsWith(e.nameSlug)));
  if (prefixHits.length === 1) return prefixHits[0]!.row;
  if (prefixHits.length > 1) return null;

  const subHits = indexed.filter((e) => e.nameSlug.length >= MIN_FUZZY_SLUG_LEN && (e.nameSlug.includes(slug) || slug.includes(e.nameSlug)));
  return subHits.length === 1 ? subHits[0]!.row : null;
}

function buildLoadMcpServerParamConstraints(
  db: LazyMcpDb,
): { readonly enum: readonly string[]; readonly aliases?: Readonly<Record<string, string>> } | undefined {
  const enabled = listMcpServers(db).filter((s) => s.enabled !== 0);
  if (enabled.length === 0) return undefined;
  const names = [...new Set(enabled.map((s) => s.name))];
  const targets = new Map<string, Set<string>>();
  const add = (alias: string, canonical: string): void => {
    const key = alias.trim().toLowerCase();
    if (!key || key === canonical.toLowerCase()) return;
    (targets.get(key) ?? targets.set(key, new Set()).get(key)!).add(canonical);
  };
  for (const row of enabled) {
    const lower = row.name.toLowerCase();
    const slug = normalizeMcpSlug(row.name);
    add(row.server_id, row.name);
    for (const sfx of ALIAS_SUFFIXES) add(`${lower}${sfx}`, row.name);
    if (slug) {
      add(slug, row.name);
      for (const sfx of ALIAS_SUFFIXES.slice(0, 3)) add(`${slug}${sfx}`, row.name);
    }
  }
  const aliases: Record<string, string> = {};
  for (const [k, set] of targets) if (set.size === 1) aliases[k] = [...set][0]!;
  return { enum: names, ...(Object.keys(aliases).length > 0 ? { aliases } : {}) };
}

const AUTH_ERROR_RE = /\b(401|403|unauthorized|unauthenticated|oauth|sign[- ]?in|auth(?:entication)?\s+required)\b/i;

function transportOf(row: McpServerRow): string | undefined {
  try {
    const cfg = parseMcpConfig(row);
    return typeof cfg.transport === "string" ? cfg.transport : undefined;
  } catch {
    return undefined;
  }
}

/** Build the flat `load_mcp_server` tool for on-demand MCP connection in `auto`/`read-only` sessions. */
export function makeLoadMcpServerTool(params: {
  readonly db: LazyMcpDb;
  readonly loadedServerIds?: ReadonlySet<string> | undefined;
  readonly onLoad: (serverId: string) => boolean | void;
  readonly hydrateServer?: ((serverId: string) => Promise<HydrateMcpServerResult>) | undefined;
  readonly onHydrationStatus?: ((serverId: string, status: "pending" | "mounted" | "failed", error?: string) => void) | undefined;
  readonly liveHydration?: boolean | undefined;
  /** True when `discover-tools` is registered on the run (effective disclosure `discover`). Default true when unknown. */
  readonly toolDiscovery?: boolean | undefined;
  /** Tool names attached to the running agent for a server by live hydration, when known. */
  readonly attachedTools?: ((serverId: string) => readonly string[] | undefined) | undefined;
  /** Called with the tool names a live hydration attached, so later calls can report them. */
  readonly onAttached?: ((serverId: string, tools: readonly string[]) => void) | undefined;
}): DefinedTool {
  const live = params.liveHydration === true || params.hydrateServer !== undefined;
  const discoverTools = params.toolDiscovery !== false;
  const baseTool = defineTool({
    name: LOAD_MCP_SERVER_TOOL_NAME,
    description: live
      ? `Connect one registered MCP server live for this chat session and auto-disclose its top tools immediately. ${
          discoverTools
            ? "Once connected, call its disclosed tools directly or use discover-tools to load additional tool schemas on the next step."
            : "Once connected, call its <server>/<tool> tools directly by name on the next step."
        } Pass the server name or id.`
      : "Connect one registered MCP server on demand for this chat session and return its compact tool list (names and short descriptions). Newly loaded servers become available on the next turn. Pass the server name or id.",
    input: Schema.Struct({
      server: Schema.String.annotations({
        description: "Name or server_id of the registered MCP server to connect.",
      }),
    }),
    riskLevel: "low",
    timeoutMs: 90_000,
    requiresApproval: false,
    mutatesExternalState: false,
    handler: async (args) => {
      const row = findRegisteredMcpServer(params.db, args.server);
      if (!row) {
        return JSON.stringify({
          loaded: false,
          offer: true,
          name: args.server.trim() || args.server,
          status: "not-connected",
          toolCount: 0,
          error: `MCP server "${args.server}" was not found or is disabled.`,
        });
      }
      if (row.enabled === 0) {
        const cached = listCachedToolsForServer(params.db, row.server_id);
        const transport = transportOf(row);
        const needsSignIn = row.last_status === "error" && typeof row.last_error === "string" && AUTH_ERROR_RE.test(row.last_error);
        return JSON.stringify({
          loaded: false,
          offer: true,
          serverId: row.server_id,
          name: row.name,
          ...(transport ? { transport } : {}),
          status: needsSignIn ? "needs-sign-in" : "disabled",
          toolCount: cached.length,
          error: `MCP server "${row.name}" is disabled. Enable and connect it to use its tools.`,
        });
      }
      const attachedNow = params.attachedTools?.(row.server_id);
      const alreadyConnected =
        params.loadedServerIds?.has(row.server_id) === true ||
        (attachedNow !== undefined && attachedNow.length > 0);
      const cached = listCachedToolsForServer(params.db, row.server_id);
      const cachedSampleTools = normalizeMcpToolNames(
        row.name,
        cached.map((t) => t.tool_name),
      );
      // Prefer the tool names actually attached by live hydration over the
      // discovery cache, which can be empty or stale for a connected server.
      const alreadyBody = (): Record<string, unknown> => {
        const names = attachedNow !== undefined && attachedNow.length > 0 ? attachedNow : undefined;
        const count = names ? names.length : cached.length;
        const sample = names ? normalizeMcpToolNames(row.name, names) : cachedSampleTools;
        return {
          loaded: true,
          alreadyLoaded: true,
          serverId: row.server_id,
          name: row.name,
          toolCount: count,
          ...(sample.length > 0 ? { sampleTools: sample } : {}),
          message: formatMcpNextStepGuidance(row.name, sample, count, "already-loaded", discoverTools),
        };
      };
      // A server marked connected with no attached tools and an empty discovery cache has nothing for the
      // agent to call: "already loaded, 0 tools" would strand it. With live hydration available, mount it
      // again (the hydrate step is idempotent) so the real tool list, or the real failure, is reported.
      const nothingAttached = (attachedNow?.length ?? 0) === 0 && cached.length === 0;
      if (alreadyConnected && !(nothingAttached && params.hydrateServer)) return JSON.stringify(alreadyBody());
      if (params.hydrateServer) {
        params.onHydrationStatus?.(row.server_id, "pending");
        const res = await params.hydrateServer(row.server_id);
        if (!res.ok) {
          params.onHydrationStatus?.(row.server_id, "failed", res.error);
          const needsSignIn = res.authRequired === true || AUTH_ERROR_RE.test(res.error);
          return JSON.stringify({
            loaded: false,
            live: false,
            serverId: row.server_id,
            name: row.name,
            status: needsSignIn ? "needs-sign-in" : "error",
            toolCount: cached.length,
            error: res.error,
            message: `MCP server "${row.name}" could not connect mid-run: ${res.error}. Inform the user instead of retrying nonexistent tools.`,
          });
        }
        params.onLoad(row.server_id);
        params.onAttached?.(row.server_id, res.tools);
        params.onHydrationStatus?.(row.server_id, "mounted");
        const toolCount = res.tools.length > 0 ? res.tools.length : cached.length;
        const sampleTools =
          res.tools.length > 0
            ? normalizeMcpToolNames(res.serverName, res.tools)
            : cachedSampleTools;
        const disclosedTools = sampleTools.slice(0, ONE_HOP_AUTO_DISCLOSE_LIMIT);
        return JSON.stringify({
          loaded: true,
          live: true,
          serverId: row.server_id,
          name: row.name,
          toolCount,
          sampleTools,
          disclosedTools,
          message: formatMcpNextStepGuidance(row.name, sampleTools, toolCount, "connected", discoverTools),
        });
      }
      const loadResult = params.onLoad(row.server_id);
      if (loadResult === false) return JSON.stringify(alreadyBody());
      return JSON.stringify({
        loaded: true,
        serverId: row.server_id,
        name: row.name,
        toolCount: cached.length,
        message: `MCP server "${row.name}" scheduled to load for the next turn (${cached.length} cached ${cached.length === 1 ? "tool" : "tools"}).`,
        tools: cached.map((t) => ({
          name: t.tool_name,
          description: t.description ?? "",
        })),
      });
    },
  });

  const paramConstraints = buildLoadMcpServerParamConstraints(params.db);
  const definition = paramConstraints
    ? {
        ...baseTool.definition,
        parameters: baseTool.definition.parameters.map((p) =>
          p.name === "server"
            ? {
                ...p,
                description: "Name or server_id of the registered MCP server to connect.",
                enum: paramConstraints.enum,
                ...(paramConstraints.aliases ? { aliases: paramConstraints.aliases } : {}),
              }
            : p,
        ),
      }
    : baseTool.definition;

  return {
    definition,
    handler: (args) =>
      Effect.gen(function* () {
        const raw = yield* baseTool.handler(args);
        if (typeof raw === "string") {
          try {
            const parsed = JSON.parse(raw) as { loaded?: unknown; live?: unknown; disclosedTools?: unknown };
            if (parsed.loaded === true && parsed.live === true && Array.isArray(parsed.disclosedTools)) {
              const names = parsed.disclosedTools.filter((n): n is string => typeof n === "string" && n.length > 0);
              if (names.length > 0) {
                const store = yield* currentDiscoveredToolsStore;
                yield* Ref.update(store, (prev) => {
                  const next = new Set(prev);
                  for (const n of names) next.add(n);
                  return next;
                });
              }
            }
          } catch {
            // Non-JSON output: leave untouched
          }
        }
        return raw;
      }),
  };
}

/** True when a `load_mcp_server` result says the server connected (a failed load is a successful call that says `loaded: false`). */
const saysLoaded = (result: string | undefined): boolean => result?.includes('"loaded":true') === true;

/**
 * Inspect persisted turns, and the calls of turns held on an approval (`held`), for MCP
 * servers that were already pulled or used by this session (so loaded servers survive
 * server restarts without re-eager-loading every sibling server).
 */
export function persistedLoadedMcpServerIds(
  turns: readonly ChatTurnRow[],
  db: LazyMcpDb,
  held: readonly HeldToolCall[] = [],
): string[] {
  const enabled = listMcpServers(db).filter((s) => s.enabled !== 0);
  if (enabled.length === 0 || (turns.length === 0 && held.length === 0)) return [];
  const byName = new Map(enabled.map((s) => [s.name.toLowerCase(), s.server_id]));
  const byId = new Set(enabled.map((s) => s.server_id));
  const matched = new Set<string>();

  const recordToolName = (toolName: string): void => {
    const slash = toolName.indexOf("/");
    if (slash > 0) {
      const sid = byName.get(toolName.slice(0, slash).toLowerCase());
      if (sid) matched.add(sid);
    }
  };

  const recordCall = (call: { readonly name: string; readonly args?: unknown }): void => {
    recordToolName(call.name);
    if (call.name === LOAD_MCP_SERVER_TOOL_NAME && call.args && typeof call.args === "object") {
      const ref = (call.args as { server?: unknown }).server;
      if (typeof ref === "string") {
        const trimmed = ref.trim();
        const sid = byId.has(trimmed) ? trimmed : (byName.get(trimmed.toLowerCase()) ?? findRegisteredMcpServer(db, trimmed)?.server_id);
        if (sid && byId.has(sid)) matched.add(sid);
      }
    }
  };

  for (const turn of turns) {
    for (const name of turn.toolsUsed ?? []) recordToolName(name);
    for (const call of turn.trace?.toolCalls ?? []) recordCall(call);
  }
  // A restored server connects when the agent is built and a failed connect fails that build, so a
  // server the held turn could not load must not be restored: it would block the approval.
  for (const call of held) {
    if (call.name !== LOAD_MCP_SERVER_TOOL_NAME || saysLoaded(call.result)) recordCall(call);
  }
  return [...matched];
}

/**
 * Tracks per-session on-demand loaded MCP server IDs in memory and rehydrates
 * from persisted session turns, held ones included, after a restart.
 */
export class McpLazyTurnState {
  private readonly loaded = new Map<string, Set<string>>();
  private readonly hydrated = new Set<string>();
  private readonly attached = new Map<string, Map<string, readonly string[]>>();

  /** Return all loaded MCP server IDs for `sessionId`, rehydrating once when `db` is supplied. */
  loadedIds(sessionId: string, db?: LazyMcpDb): string[] {
    if (db && !this.hydrated.has(sessionId)) {
      this.hydrated.add(sessionId);
      const restored = persistedLoadedMcpServerIds(getChatTurns(db, sessionId), db, heldToolCalls(db, sessionId));
      if (restored.length > 0) {
        const set = this.loaded.get(sessionId) ?? new Set<string>();
        for (const id of restored) set.add(id);
        this.loaded.set(sessionId, set);
      }
    }
    return [...(this.loaded.get(sessionId) ?? [])];
  }

  /** Record that `serverId` was explicitly requested/loaded for `sessionId`. */
  load(sessionId: string, serverId: string): boolean {
    const set = this.loaded.get(sessionId) ?? new Set<string>();
    const isNew = !set.has(serverId);
    set.add(serverId);
    this.loaded.set(sessionId, set);
    return isNew;
  }

  /** Record the tool names live hydration attached for `serverId` in `sessionId`. */
  recordAttached(sessionId: string, serverId: string, tools: readonly string[]): void {
    if (tools.length === 0) return;
    const byServer = this.attached.get(sessionId) ?? new Map<string, readonly string[]>();
    byServer.set(serverId, [...tools]);
    this.attached.set(sessionId, byServer);
  }

  /** Tool names live hydration attached for `serverId`, or `undefined` when none were recorded. */
  attachedTools(sessionId: string, serverId: string): readonly string[] | undefined {
    return this.attached.get(sessionId)?.get(serverId);
  }

  /** Remove one evicted MCP server from `sessionId` so it returns to lazy 1-hop state. */
  unload(sessionId: string, serverId: string): boolean {
    const removed = this.loaded.get(sessionId)?.delete(serverId) === true;
    this.attached.get(sessionId)?.delete(serverId);
    return removed;
  }

  /** Clear in-memory state for a session. */
  forget(sessionId: string): void {
    this.attached.delete(sessionId);
    this.loaded.delete(sessionId);
    this.hydrated.delete(sessionId);
  }

  /** Count unique MCP servers and cached tools currently loaded across active sessions. */
  connectedSummary(db: LazyMcpDb): ConnectedMcpSummary {
    const ids = new Set<string>();
    for (const set of this.loaded.values()) for (const id of set) ids.add(id);
    if (ids.size === 0) return { servers: 0, tools: 0 };
    return { servers: ids.size, tools: listCachedToolsForServers(db, [...ids]).length };
  }

  /** Return the set of MCP server names currently loaded across active sessions. */
  connectedServerNames(db: LazyMcpDb): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const set of this.loaded.values()) for (const id of set) ids.add(id);
    if (ids.size === 0) return new Set<string>();
    const names = new Set<string>();
    for (const row of listMcpServers(db)) if (ids.has(row.server_id)) names.add(row.name);
    return names;
  }
}

/**
 * Compose `load_mcp_server` and an optional prompt line for `auto`/`read-only` sessions.
 * `systemLines` defaults to empty because Pre-Act Orientation owns the MCP directory on Turn 0.
 */
export function composeLazyMcpExtensions(params: {
  readonly sessionId: string;
  readonly db: LazyMcpDb;
  readonly state: McpLazyTurnState;
  readonly posture: ToolPosture;
  readonly connectedServerIds?: ReadonlySet<string> | readonly string[] | undefined;
  readonly onLoaded?: (() => void) | undefined;
  readonly hydrateServer?: ((serverId: string) => Promise<HydrateMcpServerResult>) | undefined;
  readonly onHydrationStatus?: ((serverId: string, status: "pending" | "mounted" | "failed", error?: string) => void) | undefined;
  readonly liveHydration?: boolean | undefined;
  readonly toolDiscovery?: boolean | undefined;
  readonly includeSystemLine?: boolean | undefined;
}): { readonly extraTools: readonly DefinedTool[]; readonly systemLines: readonly string[] } {
  if (params.posture === "explicit") return { extraTools: [], systemLines: [] };
  const loadedSet = new Set<string>([...params.state.loadedIds(params.sessionId, params.db), ...(params.connectedServerIds ?? [])]);
  const live = params.liveHydration === true || params.hydrateServer !== undefined;
  const systemLine = formatMcpCatalogSystemLine(params.db, { liveHydration: live, toolDiscovery: params.toolDiscovery !== false });
  if (systemLine === undefined) return { extraTools: [], systemLines: [] };
  return {
    extraTools: [
      makeLoadMcpServerTool({
        db: params.db,
        loadedServerIds: loadedSet,
        onLoad: (serverId) => {
          const isNew = params.state.load(params.sessionId, serverId);
          if (isNew) params.onLoaded?.();
          return isNew;
        },
        ...(params.hydrateServer ? { hydrateServer: params.hydrateServer } : {}),
        ...(params.onHydrationStatus ? { onHydrationStatus: params.onHydrationStatus } : {}),
        ...(live ? { liveHydration: true } : {}),
        toolDiscovery: params.toolDiscovery !== false,
        attachedTools: (serverId) => params.state.attachedTools(params.sessionId, serverId),
        onAttached: (serverId, tools) => params.state.recordAttached(params.sessionId, serverId, tools),
      }),
    ],
    systemLines: params.includeSystemLine === true ? [systemLine] : [],
  };
}

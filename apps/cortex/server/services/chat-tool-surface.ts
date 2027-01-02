/**
 * Chat Inspector `Tool Surface` resolver (`#653`).
 *
 * Returns truthful live tool surface data from `ToolSurfaceResolvedEmitted`
 * events when a chat turn has executed, or the session's configured effective
 * tool surface before any run has fired — enriched with tool source,
 * `ToolEffect` / MCP annotations, and the governing `TrustGrant` / `trustMode`
 * / posture rule.
 */
import { Effect } from "effect";
import { parseTrustTarget, type MCPTrustMode, type TrustGrant, type TrustScope } from "@reactive-agents/core";
import { foldToolSurface, type ToolSurfaceEventLike } from "@reactive-agents/ui-core";
import type { ToolEffect } from "@reactive-agents/tools";
import { listMcpServers, parseMcpConfig } from "../db/mcp-queries.js";
import type { CortexDb } from "../db/toolset-queries.js";
import { makeSqliteTrustGrantStore } from "./sqlite-trust-grant-store.js";
import { findCallerBotIdForSession } from "./bot-worker-lookup.js";
import { buildToolCatalog, type CortexToolCatalogEntry } from "./tool-catalog.js";
import { chatAsksQuestions, chatMetaTools } from "./chat-meta-tools.js";
import { resolveEnableTools } from "./chat-tool-params.js";
import { isLongHorizonConfig, OPT_IN_TOOLS, SHELL_TOOL_NAME, usesLeanCore, wantsCortexTool } from "./posture-tool-surface.js";
import { resolveToolPostureBundle, type ToolPosture } from "./tool-posture.js";
import { CORTEX_TOOL_NAME } from "../ops/types.js";

/** Display status of a tool on the Chat Inspector Tool Surface. */
export type ChatToolSurfaceStatus = "active" | "lazy" | "owed" | "excluded";

/** MCP annotation classification badge. */
export type ChatToolSurfaceAnnotation = "readOnlyHint" | "unannotated" | "destructive";

/** Governing policy rule explaining how this tool is authorized or gated. */
export interface ChatToolSurfaceGoverningRule {
  readonly kind: "grant" | "mcp-trust-mode" | "posture";
  readonly label: string;
  readonly grantId?: string;
  readonly scope?: TrustScope;
  readonly trustMode?: MCPTrustMode;
  readonly settingsHref?: string;
}

/** One tool row in the Chat Inspector Tool Surface tab. */
export interface ChatToolSurfaceRow {
  readonly name: string;
  /** `built-in`, `meta`, `mcp:<server>`, or `skill`. */
  readonly source: string;
  readonly status: ChatToolSurfaceStatus;
  readonly effect: ToolEffect;
  readonly annotation?: ChatToolSurfaceAnnotation;
  readonly reason: string;
  readonly governingRule: ChatToolSurfaceGoverningRule;
}

/** Full payload returned by `GET /api/chat/sessions/:sessionId/tool-surface`. */
export interface ChatToolSurfaceResponse {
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
  readonly rows: readonly ChatToolSurfaceRow[];
}

/** Minimal chat session shape needed to compute the effective tool surface. */
export interface ChatSessionLike {
  readonly sessionId: string;
  readonly agentConfig?: Record<string, unknown>;
  /** Plan mode adds tools to the next agent; absent reads as `execute`. */
  readonly mode?: "plan" | "execute";
}

const VALID_POSTURES: ReadonlySet<string> = new Set([
  "auto",
  "read-only",
  "require-approval",
  "edits-only",
  "answer-for-me",
  "explicit",
]);

const MCP_AUTO_DEFAULT_NOTE = "MCP read-only hints auto-run";
const TRUST_SETTINGS_HREF = "/settings?tab=trust";

function resolveSessionPosture(cfg: Record<string, unknown> | undefined): ToolPosture {
  const raw =
    (typeof cfg?.toolPosture === "string" ? cfg.toolPosture : undefined) ??
    (typeof cfg?.approvalPosture === "string" ? cfg.approvalPosture : undefined) ??
    (typeof cfg?.posture === "string" ? cfg.posture : undefined);
  if (raw && VALID_POSTURES.has(raw)) return raw as ToolPosture;
  return "auto";
}

function splitMcpName(name: string): { readonly server: string; readonly tool: string } | undefined {
  const idx = name.indexOf("/");
  if (idx <= 0 || idx >= name.length - 1) return undefined;
  return { server: name.slice(0, idx), tool: name.slice(idx + 1) };
}

function resolveMcpTrustModeForServer(
  serverConfig: { readonly trustMode?: unknown; readonly readOnly?: unknown; readonly trustAnnotations?: unknown } | undefined,
  posture: string,
): MCPTrustMode {
  const mode = serverConfig?.trustMode;
  if (
    mode === "ask" ||
    mode === "trust-hints" ||
    mode === "read-only-server" ||
    mode === "trust-all"
  ) {
    return mode;
  }
  if (serverConfig?.readOnly === true) return "read-only-server";
  if (serverConfig?.trustAnnotations === true) return "trust-hints";
  return posture === "auto" || posture === "answer-for-me" ? "trust-hints" : "ask";
}

function findMatchingGrant(
  toolName: string,
  grants: readonly TrustGrant[],
  sessionId: string,
  workspaceRoot: string | undefined,
): TrustGrant | undefined {
  const mcp = splitMcpName(toolName);
  const scopeRank: Readonly<Record<TrustScope, number>> = {
    session: 0,
    bot: 1,
    workspace: 2,
    global: 3,
  };

  const matched = grants.filter((g) => {
    if (g.revokedAt !== undefined) return false;
    if (g.scope === "session" && g.scopeOwnerId !== sessionId) return false;
    if (g.scope === "workspace" && workspaceRoot && g.workspaceRoot && g.workspaceRoot !== workspaceRoot) {
      return false;
    }
    const parsed = parseTrustTarget(g.target);
    if (!parsed) return false;
    if (parsed.kind === "tool") return parsed.name === toolName;
    if (parsed.kind === "shell" || parsed.kind === "shell-exact") return toolName === SHELL_TOOL_NAME;
    if (parsed.kind === "path") return parsed.tool === toolName;
    if (parsed.kind === "mcp" && mcp) {
      return parsed.server === mcp.server && (parsed.wildcard || parsed.tool === mcp.tool);
    }
    return false;
  });

  matched.sort((a, b) => scopeRank[a.scope] - scopeRank[b.scope]);
  return matched[0];
}

function deriveAnnotation(
  entry: CortexToolCatalogEntry | undefined,
  isMcp: boolean,
): ChatToolSurfaceAnnotation | undefined {
  if (!isMcp) {
    if (entry?.effect === "destructive") return "destructive";
    return undefined;
  }
  if (entry?.annotations?.destructiveHint === true || entry?.effect === "destructive") {
    return "destructive";
  }
  if (entry?.annotations?.readOnlyHint === true) {
    return "readOnlyHint";
  }
  return "unannotated";
}

function deriveGoverningRule(
  toolName: string,
  isMcp: boolean,
  mcpServerName: string | undefined,
  grants: readonly TrustGrant[],
  mcpServerModes: ReadonlyMap<string, MCPTrustMode>,
  posture: string,
  sessionId: string,
  workspaceRoot: string | undefined,
): ChatToolSurfaceGoverningRule {
  const grant = findMatchingGrant(toolName, grants, sessionId, workspaceRoot);
  if (grant) {
    return {
      kind: "grant",
      label: `${grant.scope} grant · ${grant.target}`,
      grantId: grant.id,
      scope: grant.scope,
      settingsHref: TRUST_SETTINGS_HREF,
    };
  }
  if (isMcp && mcpServerName) {
    const mode = mcpServerModes.get(mcpServerName) ?? resolveMcpTrustModeForServer(undefined, posture);
    return {
      kind: "mcp-trust-mode",
      label: `MCP trustMode: ${mode}`,
      trustMode: mode,
      settingsHref: TRUST_SETTINGS_HREF,
    };
  }
  return {
    kind: "posture",
    label: `${posture} posture`,
    settingsHref: TRUST_SETTINGS_HREF,
  };
}

function deriveSource(
  name: string,
  entry: CortexToolCatalogEntry | undefined,
): { readonly source: string; readonly isMcp: boolean; readonly mcpServerName?: string } {
  if (entry?.kind === "mcp" || name.includes("/")) {
    const split = splitMcpName(name);
    const srv = entry?.serverName ?? split?.server ?? "mcp";
    return { source: `mcp:${srv}`, isMcp: true, mcpServerName: srv };
  }
  if (entry?.kind === "meta") return { source: "meta", isMcp: false };
  if (name.startsWith("skill:") || name === "activate-skill" || name === "get-skill-section") {
    return { source: "skill", isMcp: false };
  }
  return { source: "built-in", isMcp: false };
}

function mapFoldedStatus(
  foldedStatus: "callable" | "listed" | "hidden",
  reason: string,
): ChatToolSurfaceStatus {
  const lower = reason.toLowerCase();
  if (foldedStatus === "callable") {
    if (lower.includes("owed") || lower.includes("required")) return "owed";
    return "active";
  }
  if (
    foldedStatus === "listed" ||
    lower.includes("lazy-undisclosed") ||
    lower.includes("listed in the tool index") ||
    lower.includes("past the ")
  ) {
    return "lazy";
  }
  return "excluded";
}

function loadRunToolSurfaceEvents(db: CortexDb, runId: string): ToolSurfaceEventLike[] {
  try {
    const rows = db
      .prepare(
        `SELECT type, payload, ts FROM cortex_events
         WHERE run_id = ? AND type = 'ToolSurfaceResolvedEmitted'
         ORDER BY ts ASC`,
      )
      .all(runId) as Array<{ type: string; payload: string; ts: number }>;
    return rows.flatMap((r) => {
      try {
        const parsed = JSON.parse(r.payload) as Record<string, unknown>;
        return [{ type: r.type, payload: parsed, ts: r.ts }];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

const STATUS_SORT: Readonly<Record<ChatToolSurfaceStatus, number>> = {
  owed: 0,
  active: 1,
  lazy: 2,
  excluded: 3,
};

/**
 * Resolve the Chat Inspector `Tool Surface` payload for a chat session and
 * optional selected turn `runId`.
 */
export function resolveChatToolSurface(
  db: CortexDb,
  session: ChatSessionLike,
  opts: { readonly runId?: string } = {},
): ChatToolSurfaceResponse {
  const cfg = session.agentConfig;
  const posture = resolveSessionPosture(cfg);
  const workspaceRoot =
    typeof cfg?.workspace === "string" && cfg.workspace.trim().length > 0
      ? cfg.workspace.trim()
      : undefined;

  const catalog = buildToolCatalog(db);
  const catalogByName = new Map<string, CortexToolCatalogEntry>();
  for (const entry of catalog) {
    catalogByName.set(entry.name, entry);
  }

  const mcpServerModes = new Map<string, MCPTrustMode>();
  for (const srv of listMcpServers(db)) {
    const parsedCfg = parseMcpConfig(srv);
    mcpServerModes.set(srv.name, resolveMcpTrustModeForServer(parsedCfg, posture));
  }

  const trustStore = makeSqliteTrustGrantStore(db);
  const grants = Effect.runSync(trustStore.list({}));

  const runId = opts.runId?.trim();
  const folded = runId ? foldToolSurface(loadRunToolSurfaceEvents(db, runId)) : undefined;

  const rows: ChatToolSurfaceRow[] = [];

  if (folded) {
    for (const r of folded.rows) {
      const entry = catalogByName.get(r.name);
      const { source, isMcp, mcpServerName } = deriveSource(r.name, entry);
      const status = mapFoldedStatus(r.status, r.reason);
      const effect: ToolEffect = entry?.effect ?? "unknown";
      const annotation = deriveAnnotation(entry, isMcp);
      const governingRule = deriveGoverningRule(
        r.name,
        isMcp,
        mcpServerName,
        grants,
        mcpServerModes,
        posture,
        session.sessionId,
        workspaceRoot,
      );
      rows.push({
        name: r.name,
        source,
        status,
        effect,
        ...(annotation !== undefined ? { annotation } : {}),
        reason: r.reason || (status === "active" ? "Shown to the model and callable." : "Resolved by kernel surface."),
        governingRule,
      });
    }
  } else {
    // Graceful pre-run state: what the session's next agent is permitted, which the kernel shows whole
    // unless the session set `focusedTools`.
    const sessionCfg = { ...cfg, toolPosture: posture };
    const permitted = new Set<string>();
    if (resolveEnableTools(sessionCfg)) {
      const focused = (cfg?.rawConfig as { tools?: { focusedTools?: unknown } } | undefined)?.tools?.focusedTools;
      const shown = (name: string): boolean => !Array.isArray(focused) || focused.length === 0 || focused.includes(name);
      const own = resolveToolPostureBundle(sessionCfg, db).mergedTools.filter((n) => !n.endsWith("/*"));
      // A `/skill cortex` pin is per turn, so the pre-run view cannot know it.
      const cortex = wantsCortexTool({
        posture,
        agentControl: cfg?.agentControl === true,
        botHome:
          cfg?.isBotHomeChat === true ||
          cfg?.isBotWorkerChat === true ||
          findCallerBotIdForSession(db, session.sessionId) !== null,
        hasCortexPin: false,
        agentConfig: cfg,
      });
      if (cortex) own.push(CORTEX_TOOL_NAME);
      for (const name of own) if (shown(name)) permitted.add(name);
      permitted.add("final-answer");
      const mode = session.mode ?? "execute";
      const meta = chatMetaTools(cfg?.metaTools, mode, true, isLongHorizonConfig(cfg));
      for (const name of ["brief", "find", "pulse", "recall", "todo"] as const) {
        if (meta?.enabled !== false && meta?.[name] === true) permitted.add(name);
      }
      if (chatAsksQuestions(sessionCfg, mode)) permitted.add("request_user_input");
    }
    for (const name of new Set([...catalog.map((e) => e.name), ...permitted])) {
      const entry = catalogByName.get(name);
      if (entry?.disabled) continue;
      const { source, isMcp, mcpServerName } = deriveSource(name, entry);
      const status: ChatToolSurfaceStatus = permitted.has(name) ? "active" : isMcp ? "lazy" : "excluded";
      const reason =
        status === "active"
          ? "Shown to the model from its first call."
          : isMcp
            ? "Joins the tool list when its MCP server loads."
            : entry?.kind === "meta"
              ? "Off until this session turns it on."
              : usesLeanCore(posture) && OPT_IN_TOOLS.has(name)
                ? "Off until this session's tools name it."
                : "Off for this session: its posture, tools setting or focusedTools leaves it out.";

      const annotation = deriveAnnotation(entry, isMcp);
      const governingRule = deriveGoverningRule(
        name,
        isMcp,
        mcpServerName,
        grants,
        mcpServerModes,
        posture,
        session.sessionId,
        workspaceRoot,
      );

      rows.push({
        name,
        source,
        status,
        effect: entry?.effect ?? "unknown",
        ...(annotation !== undefined ? { annotation } : {}),
        reason,
        governingRule,
      });
    }
  }

  rows.sort((a, b) => STATUS_SORT[a.status] - STATUS_SORT[b.status] || a.name.localeCompare(b.name));

  const counts = { active: 0, lazy: 0, owed: 0, excluded: 0 };
  for (const row of rows) counts[row.status]++;

  return {
    source: folded ? "run-event" : "session-config",
    ...(runId ? { runId } : {}),
    ...(folded ? { iteration: folded.iteration, resolutions: folded.resolutions } : {}),
    posture,
    mcpAutoDefaultNote: MCP_AUTO_DEFAULT_NOTE,
    counts,
    rows,
  };
}

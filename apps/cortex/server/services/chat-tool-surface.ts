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
import { buildToolCatalog, type CortexToolCatalogEntry } from "./tool-catalog.js";
import {
  LAZY_DISCOVERABLE_BUILTINS,
  SHELL_TOOL_NAME,
  builtinFocusedUpFront,
  builtinOnSurface,
  isLongHorizonConfig,
  offersShell,
} from "./posture-tool-surface.js";
import type { ToolPosture } from "./tool-posture.js";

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
}

const VALID_POSTURES: ReadonlySet<string> = new Set([
  "auto",
  "read-only",
  "require-approval",
  "edits-only",
  "answer-for-me",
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
  opts: { readonly runId?: string; readonly prompt?: string } = {},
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
    // Graceful pre-run state: compute effective configured tool surface from session config + catalog.
    for (const entry of catalog) {
      if (entry.disabled) continue;
      const { source, isMcp, mcpServerName } = deriveSource(entry.name, entry);
      let status: ChatToolSurfaceStatus;
      let reason: string;

      if (entry.name === SHELL_TOOL_NAME) {
        status = offersShell(posture) ? "active" : "excluded";
        reason =
          status === "active"
            ? "Available upfront under this session's posture."
            : "Excluded by this session's posture.";
      } else if (entry.kind === "built-in") {
        if (!builtinOnSurface(posture, entry.name)) {
          status = "excluded";
          reason = `Excluded by "${posture}" posture.`;
        } else if (posture === "read-only" && entry.effect !== "read") {
          status = "excluded";
          reason = "Excluded in read-only posture.";
        } else if (builtinFocusedUpFront(posture, entry.name, { longHorizon: isLongHorizonConfig(cfg), prompt: opts.prompt })) {
          status = "active";
          reason = "Pinned upfront on iteration 0.";
        } else if (LAZY_DISCOVERABLE_BUILTINS.has(entry.name)) {
          status = "lazy";
          reason = "Deferred until loaded via discover-tools.";
        } else {
          status = "lazy";
          reason = "Available on demand.";
        }
      } else if (entry.kind === "meta") {
        status = entry.name === "discover-tools" || entry.name === "final-answer" ? "active" : "lazy";
        reason =
          status === "active"
            ? "Available for tool discovery and completion."
            : "Offered when harness preconditions are met.";
      } else if (isMcp) {
        status = "lazy";
        reason = "MCP tool indexed lazily until needed or discovered.";
      } else {
        status = "active";
        reason = "Configured custom tool.";
      }

      const annotation = deriveAnnotation(entry, isMcp);
      const governingRule = deriveGoverningRule(
        entry.name,
        isMcp,
        mcpServerName,
        grants,
        mcpServerModes,
        posture,
        session.sessionId,
        workspaceRoot,
      );

      rows.push({
        name: entry.name,
        source,
        status,
        effect: entry.effect,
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

/**
 * TrustGrant suggestion, normalization, and persistence helpers shared by
 * `ChatApprovals` (`chat-approvals.ts`). Extracted so `chat-approvals.ts` stays
 * focused on durable approval lifecycle and below the 800 LOC compliance bar.
 */
import { Effect } from "effect";
import type { PauseReasonKind, TrustGrantApprovalPayload } from "@reactive-agents/core";
import {
  suggestTrustGrantsForRequest,
  type SuggestedTrustGrantOption,
  type ToolEffect,
} from "@reactive-agents/tools";
import type { CortexDb } from "../db/toolset-queries.js";
import { getChatSession } from "../db/chat-queries.js";
import { collectDecideGrants, type DecideOptions } from "./durable-approvals.js";
import { emitResourceChanged } from "./resource-events.js";
import { resolveEffectiveSessionWorkspace } from "./session-scratch-dir.js";
import { makeSqliteTrustGrantStore } from "./sqlite-trust-grant-store.js";

/** Options for resolving a chat session's effective workspace root. */
export interface WorkspaceRootForChatSessionOptions {
  /** Override the base directory for per-session scratch workspaces (defaults to `resolveScratchBaseDir()`). */
  readonly scratchBaseDir?: string | undefined;
  /** Optional environment map for scratch base directory resolution. */
  readonly env?: NodeJS.ProcessEnv | undefined;
}

const toToolEffect = (raw: string | undefined): ToolEffect | undefined =>
  raw === "read" || raw === "write" || raw === "destructive" || raw === "unknown"
    ? raw
    : undefined;

/**
 * Read the effective workspace root for a chat session: explicit `agentConfig.workspace`,
 * then explicit `agentConfig.terminalShellOptions.cwd`, falling back to the session's
 * isolated scratch directory when the session exists without an explicit workspace.
 * Never mutates `chat_sessions.agent_config` or creates directories on disk.
 */
export function workspaceRootForChatSession(
  db: CortexDb,
  sessionId: string,
  opts?: WorkspaceRootForChatSessionOptions,
): string | undefined {
  try {
    const session = getChatSession(db, sessionId);
    if (!session) return undefined;
    return resolveEffectiveSessionWorkspace(session.agentConfig, sessionId, opts);
  } catch {
    return undefined;
  }
}

/** Compute server-authoritative TrustGrant suggestions for a paused chat tool call. */
export function suggestChatApprovalGrants(
  db: CortexDb | undefined,
  sessionId: string,
  req: {
    readonly toolName: string;
    readonly args: unknown;
    readonly effect?: string;
    readonly pauseReasonKind?: PauseReasonKind;
    readonly reason?: string;
  },
  opts?: WorkspaceRootForChatSessionOptions,
): readonly SuggestedTrustGrantOption[] {
  const workspaceRoot = db ? workspaceRootForChatSession(db, sessionId, opts) : undefined;
  const effect = toToolEffect(req.effect);
  return suggestTrustGrantsForRequest({
    toolName: req.toolName,
    args: req.args,
    ...(effect !== undefined ? { effect } : {}),
    ...(req.pauseReasonKind !== undefined ? { pauseReasonKind: req.pauseReasonKind } : {}),
    ...(req.reason !== undefined ? { reason: req.reason } : {}),
    hasWorkspace: workspaceRoot !== undefined,
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
  });
}

/** Normalize one approval grant payload for a chat session (owner fallback + workspace stripping on global). */
export function normalizeChatApprovalGrant(
  db: CortexDb,
  sessionId: string,
  agentId: string | undefined,
  grant: TrustGrantApprovalPayload | undefined,
  opts?: WorkspaceRootForChatSessionOptions,
): TrustGrantApprovalPayload | undefined {
  if (!grant) return undefined;
  const ownerFallback =
    grant.scope === "bot"
      ? (agentId ?? sessionId)
      : grant.scope === "global"
        ? "global"
        : sessionId;
  const { workspaceRoot, ...rest } = grant;
  const resolvedWorkspace =
    workspaceRoot !== undefined && workspaceRoot.trim().length > 0
      ? workspaceRoot
      : grant.scope === "workspace"
        ? workspaceRootForChatSession(db, sessionId, opts)
        : undefined;
  // Never stamp a per-session scratch workspaceRoot onto a global grant (matches across all sessions).
  const keepWorkspace = grant.scope !== "global" || grant.target.startsWith("path:");
  return {
    ...rest,
    scopeOwnerId: grant.scopeOwnerId ?? ownerFallback,
    ...(keepWorkspace && resolvedWorkspace !== undefined && resolvedWorkspace.trim().length > 0
      ? { workspaceRoot: resolvedWorkspace }
      : {}),
  };
}

/** Collect and normalize single `grant` and/or multi-grant `grants[]` payloads from decision options. */
export function normalizeChatApprovalGrants(
  db: CortexDb,
  sessionId: string,
  agentId: string | undefined,
  opts?: Pick<DecideOptions, "grant" | "grants">,
  workspaceOpts?: WorkspaceRootForChatSessionOptions,
): readonly TrustGrantApprovalPayload[] {
  const out: TrustGrantApprovalPayload[] = [];
  for (const g of collectDecideGrants(opts)) {
    const normalized = normalizeChatApprovalGrant(db, sessionId, agentId, g, workspaceOpts);
    if (normalized) out.push(normalized);
  }
  return out;
}

/** Persist normalized approval grants to `cortex_trust_grants` and emit resource notifications. */
export async function persistChatApprovalGrants(
  db: CortexDb,
  sessionId: string,
  grants: readonly TrustGrantApprovalPayload[],
): Promise<void> {
  if (grants.length === 0) return;
  const store = makeSqliteTrustGrantStore(db);
  for (const normalized of grants) {
    const id = await Effect.runPromise(
      store
        .upsert({
          scope: normalized.scope,
          scopeOwnerId:
            normalized.scopeOwnerId ?? (normalized.scope === "global" ? "global" : sessionId),
          ...(normalized.workspaceRoot !== undefined
            ? { workspaceRoot: normalized.workspaceRoot }
            : {}),
          target: normalized.target,
          ...(normalized.effectCeiling !== undefined
            ? { effectCeiling: normalized.effectCeiling }
            : {}),
          ...(normalized.annotationsHash !== undefined
            ? { annotationsHash: normalized.annotationsHash }
            : {}),
          ...(normalized.mcpTrustMode !== undefined
            ? { mcpTrustMode: normalized.mcpTrustMode }
            : {}),
          ...(normalized.expiresAt !== undefined ? { expiresAt: normalized.expiresAt } : {}),
          ...(normalized.ttlMs !== undefined ? { ttlMs: normalized.ttlMs } : {}),
          ...(normalized.maxCalls !== undefined ? { maxCalls: normalized.maxCalls } : {}),
          ...(normalized.maxCost !== undefined ? { maxCost: normalized.maxCost } : {}),
          ...(normalized.reason !== undefined ? { reason: normalized.reason } : {}),
        })
        .pipe(
          Effect.map((g) => g.id),
          Effect.catchAll(() => Effect.succeed(undefined)),
        ),
    );
    if (id) emitResourceChanged("trust", "grant", id);
  }
}

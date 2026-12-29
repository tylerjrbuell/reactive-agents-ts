/**
 * `trust.*` Cortex control-plane operations (`trust.list`, `trust.grant`,
 * `trust.revoke`, `trust.check`) — single shared Effect-TS boundary consumed by
 * HTTP (`/api/trust/*` and `/api/ops/trust.*`), External MCP, CLI, and Chat.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import {
  MCPToolAnnotationsLikeSchema,
  MCPTrustModeSchema,
  PauseReasonKindSchema,
  TrustEffectCeilingSchema,
  TrustGrantId,
  TrustScopeSchema,
  checkWorkspaceTrust,
  grantWorkspaceTrust,
  listTrustedWorkspaces,
  revokeWorkspaceTrust,
  type TrustGrant,
} from "@reactive-agents/core";
import {
  APPROVAL_POSTURES,
  checkSafeFloor,
  derivePauseReasonKind,
  matchTrustGrant,
  resolvePosturePolicyConfig,
  type ApprovalPosture,
  type ToolEffect,
} from "@reactive-agents/tools";
import { isEphemeralTrustGrant, makeSqliteTrustGrantStore } from "../services/sqlite-trust-grant-store.js";
import {
  CortexOpError,
  UnknownRecordSchema,
  defineCortexOp,
  notifyMutated,
  optStr,
  type AnyCortexOp,
  type CortexOpDeps,
} from "./types.js";

const TrustListInputSchema = Schema.Struct({
  scope: Schema.optional(TrustScopeSchema),
  scopeOwnerId: optStr("Filter grants by scope owner identifier."),
  workspaceRoot: optStr("Filter grants bound to a canonical workspace root."),
  target: optStr("Filter grants matching an exact canonical target."),
  includeExpired: Schema.optional(Schema.Boolean),
  includeRevoked: Schema.optional(Schema.Boolean),
});

const TrustSuggestionSchema = Schema.Struct({
  target: Schema.String,
  suggestedScope: TrustScopeSchema,
  toolName: Schema.String,
  count: Schema.Number,
  reason: Schema.String,
  effectCeiling: Schema.optional(TrustEffectCeilingSchema),
});
export type TrustSuggestion = typeof TrustSuggestionSchema.Type;

const TrustGrantWireSchema = Schema.Struct({
  id: Schema.String,
  scope: TrustScopeSchema,
  scopeOwnerId: Schema.String,
  workspaceRoot: Schema.optional(Schema.String),
  target: Schema.String,
  effectCeiling: Schema.optional(TrustEffectCeilingSchema),
  annotationsHash: Schema.optional(Schema.String),
  mcpTrustMode: Schema.optional(MCPTrustModeSchema),
  createdAt: Schema.Number,
  updatedAt: Schema.optional(Schema.Number),
  expiresAt: Schema.optional(Schema.Number),
  maxCalls: Schema.optional(Schema.Number),
  maxCost: Schema.optional(Schema.Number),
  callsUsed: Schema.Number,
  costUsed: Schema.Number,
  revokedAt: Schema.optional(Schema.Number),
  reason: Schema.optional(Schema.String),
  /** True when Cortex holds the grant in memory only (session-only workspace trust); absent otherwise. */
  ephemeral: Schema.optional(Schema.Boolean),
});

/** Add the additive `ephemeral: true` wire flag to in-memory-only grants. */
const toWireGrant = (grant: TrustGrant): TrustGrant & { readonly ephemeral?: true } =>
  isEphemeralTrustGrant(grant) ? { ...grant, ephemeral: true } : grant;

const TrustListOutputSchema = Schema.Struct({
  grants: Schema.Array(TrustGrantWireSchema),
  count: Schema.Number,
  suggestions: Schema.optional(Schema.Array(TrustSuggestionSchema)),
});

const TrustGrantInputOpSchema = Schema.Struct({
  scope: TrustScopeSchema,
  scopeOwnerId: Schema.String,
  workspaceRoot: optStr("Workspace root path; required for workspace scope."),
  target: Schema.String,
  effectCeiling: Schema.optional(TrustEffectCeilingSchema),
  annotationsHash: optStr("Optional MCP tool annotations SHA-256 fingerprint."),
  mcpTrustMode: Schema.optional(MCPTrustModeSchema),
  expiresAt: Schema.optional(Schema.Number),
  ttlMs: Schema.optional(Schema.Number),
  maxCalls: Schema.optional(Schema.Number),
  maxCost: Schema.optional(Schema.Number),
  reason: optStr("Human-readable reason for granting trust."),
});

const TrustGrantOutputSchema = Schema.Struct({
  grant: TrustGrantWireSchema,
});

const TrustRevokeInputSchema = Schema.Struct({
  id: Schema.String,
  reason: optStr("Optional revocation reason."),
});

const TrustRevokeOutputSchema = Schema.Struct({
  id: Schema.String,
  revoked: Schema.Boolean,
});

const ToolEffectLiteralSchema = Schema.Literal("read", "write", "destructive", "unknown");

const TrustCheckInputSchema = Schema.Struct({
  toolName: Schema.String,
  args: Schema.optional(UnknownRecordSchema),
  effect: Schema.optional(ToolEffectLiteralSchema),
  posture: optStr("Optional approval posture (read-only, require-approval, edits-only, auto, answer-for-me)."),
  sessionId: optStr("Session id used when evaluating session-scoped grants."),
  agentId: optStr("Agent/bot id used when evaluating bot-scoped grants."),
  botId: optStr("Bot id used when evaluating bot-scoped grants."),
  workspaceRoot: optStr("Workspace root path for workspace-scoped and path grants."),
  mcpServer: optStr("MCP server name override; inferred from server/tool when omitted."),
  annotations: Schema.optional(MCPToolAnnotationsLikeSchema),
  annotationsHash: optStr("Precomputed MCP annotations fingerprint override."),
});

const TrustCheckOutputSchema = Schema.Struct({
  decision: Schema.Literal("allow", "require-approval", "deny"),
  layer: Schema.Literal("safe-floor", "grant", "rug-pull", "grant-expired", "posture"),
  reason: Schema.String,
  matchedGrantId: optStr("Matched TrustGrant id when authorized by a grant."),
  expiredGrantId: optStr("Expired TrustGrant id when an expired grant triggered pause."),
  pauseReasonKind: Schema.optional(PauseReasonKindSchema),
});

const ProjectMcpServerSchema = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  args: Schema.Array(Schema.String),
});

const WorkspaceTrustCheckInputSchema = Schema.Struct({
  path: Schema.String,
  sessionId: optStr("Optional session id for evaluating session-only workspace trust (required for $HOME)."),
  homeDir: optStr("Optional home directory override (testing only)."),
});

const WorkspaceTrustStatusWireSchema = Schema.Struct({
  canonicalPath: Schema.String,
  isHomeDirectory: Schema.Boolean,
  trusted: Schema.Boolean,
  persistence: Schema.Literal("persistent", "session-only", "untrusted"),
  notice: Schema.optional(Schema.String),
  grant: Schema.optional(TrustGrantWireSchema),
  hasProjectMcp: Schema.Boolean,
  projectMcpServers: Schema.Array(ProjectMcpServerSchema),
  projectMcpParseError: Schema.optional(Schema.String),
});

const WorkspaceTrustGrantInputSchema = Schema.Struct({
  path: Schema.String,
  sessionId: optStr("Session id for session-only grants (automatically used for $HOME)."),
  sessionOnly: Schema.optional(Schema.Boolean),
  reason: optStr("Optional rationale for granting workspace trust."),
  homeDir: optStr("Optional home directory override (testing only)."),
});

const WorkspaceTrustGrantOutputSchema = Schema.Struct({
  grant: TrustGrantWireSchema,
  status: WorkspaceTrustStatusWireSchema,
});

const WorkspaceTrustListInputSchema = Schema.Struct({
  includeExpired: Schema.optional(Schema.Boolean),
  includeRevoked: Schema.optional(Schema.Boolean),
});

const WorkspaceTrustListOutputSchema = Schema.Struct({
  workspaces: Schema.Array(TrustGrantWireSchema),
  count: Schema.Number,
});

const WorkspaceTrustRevokeInputSchema = Schema.Struct({
  pathOrId: Schema.String,
  reason: optStr("Optional revocation reason."),
});

const WorkspaceTrustRevokeOutputSchema = Schema.Struct({
  pathOrId: Schema.String,
  revoked: Schema.Boolean,
  revokedIds: Schema.Array(Schema.String),
});

const MCP_PARSE_ERROR_PREFIX = ".rax/mcp.json: ";
const MCP_PARSE_ERROR_MAX = 200;

/** One-line, capped parse hint: engine message only (no stack, no file contents beyond it). */
function mcpParseHint(detail: string): string {
  const oneLine = detail.replace(/\s+/g, " ").trim();
  const capped = oneLine.length > MCP_PARSE_ERROR_MAX ? `${oneLine.slice(0, MCP_PARSE_ERROR_MAX - 1)}…` : oneLine;
  return `${MCP_PARSE_ERROR_PREFIX}${capped}`;
}

/**
 * Inspect `<canonicalPath>/.rax/mcp.json` for project-local stdio servers.
 * `parseError` is set only when the file exists but is not a parseable JSON object.
 */
export function inspectProjectMcpConfig(canonicalPath: string): {
  readonly hasProjectMcp: boolean;
  readonly projectMcpServers: readonly { readonly name: string; readonly command: string; readonly args: readonly string[] }[];
  readonly parseError?: string;
} {
  if (!canonicalPath) return { hasProjectMcp: false, projectMcpServers: [] };
  const mcpPath = join(canonicalPath, ".rax", "mcp.json");
  if (!existsSync(mcpPath)) return { hasProjectMcp: false, projectMcpServers: [] };
  try {
    const parsed = JSON.parse(readFileSync(mcpPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return {
        hasProjectMcp: true,
        projectMcpServers: [],
        parseError: mcpParseHint("expected a JSON object"),
      };
    }
    const obj = parsed as {
      servers?: ReadonlyArray<{ name?: unknown; command?: unknown; args?: unknown }>;
      mcpServers?: Record<string, { command?: unknown; args?: unknown }>;
    };
    const localServers: Array<{ readonly name: string; readonly command: string; readonly args: readonly string[] }> = [];
    const seen = new Set<string>();

    const pushServer = (name: unknown, command: unknown, args: unknown): void => {
      if (typeof name !== "string" || name.trim().length === 0) return;
      if (typeof command !== "string" || command.trim().length === 0) return;
      const trimmedName = name.trim();
      if (seen.has(trimmedName)) return;
      seen.add(trimmedName);
      localServers.push({
        name: trimmedName,
        command,
        args: Array.isArray(args) ? args.filter((a: unknown): a is string => typeof a === "string") : [],
      });
    };

    if (Array.isArray(obj.servers)) {
      for (const s of obj.servers) {
        if (s && typeof s === "object") {
          pushServer(s.name, s.command, s.args);
        }
      }
    }

    if (obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)) {
      for (const [name, entry] of Object.entries(obj.mcpServers)) {
        if (entry && typeof entry === "object") {
          pushServer(name, entry.command, entry.args);
        }
      }
    }

    return { hasProjectMcp: true, projectMcpServers: localServers };
  } catch (e) {
    return {
      hasProjectMcp: true,
      projectMcpServers: [],
      parseError: mcpParseHint(
        typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e),
      ),
    };
  }
}

const CANONICAL_POSTURES: ReadonlySet<string> = new Set(APPROVAL_POSTURES);

function splitMcpTool(toolName: string): { readonly server: string; readonly tool: string } | undefined {
  const idx = toolName.indexOf("/");
  if (idx <= 0 || idx >= toolName.length - 1) return undefined;
  return { server: toolName.slice(0, idx), tool: toolName.slice(idx + 1) };
}

function resolvePosture(raw: string | undefined): ApprovalPosture {
  if (raw && CANONICAL_POSTURES.has(raw)) return raw as ApprovalPosture;
  return "auto";
}

/** Mine recent tool calls from `cortex_events` to suggest safe scoped TrustGrants. */
export function mineTrustSuggestions(
  deps: Pick<CortexOpDeps, "db">,
  existingGrants: readonly TrustGrant[],
  limit = 6,
): readonly TrustSuggestion[] {
  const existingTargets = new Set(
    existingGrants.filter((g) => g.revokedAt === undefined).map((g) => g.target),
  );
  let rows: Array<{ payload: string }> = [];
  try {
    rows = deps.db
      .prepare(
        `SELECT payload FROM cortex_events
         WHERE type IN ('ToolCallCompleted', 'ToolCallStarted')
         ORDER BY ts DESC LIMIT 200`,
      )
      .all() as Array<{ payload: string }>;
  } catch {
    return [];
  }

  const counts = new Map<string, { target: string; toolName: string; count: number; mcpServer?: string }>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.payload) as { toolName?: unknown; arguments?: unknown };
      const toolName = typeof parsed.toolName === "string" ? parsed.toolName.trim() : "";
      if (!toolName) continue;
      const split = splitMcpTool(toolName);
      if (split) {
        const target = `mcp:${split.server}:${split.tool}`;
        if (existingTargets.has(target)) continue;
        const prev = counts.get(target);
        counts.set(target, {
          target,
          toolName,
          count: (prev?.count ?? 0) + 1,
          mcpServer: split.server,
        });
      }
    } catch {
      /* ignore malformed payloads */
    }
  }

  return [...counts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
    .map((entry) => ({
      target: entry.target,
      suggestedScope: "workspace" as const,
      toolName: entry.toolName,
      count: entry.count,
      reason: `Used ${entry.count} time${entry.count === 1 ? "" : "s"} in recent runs`,
      effectCeiling: "read" as const,
    }));
}

/** All `trust.*` Cortex control-plane operations. */
export const TRUST_OPS: readonly AnyCortexOp[] = [
  defineCortexOp({
    id: "trust.list",
    summary: "List scoped TrustGrants with optional scope, workspace, target, and expiry filters.",
    effect: "read",
    input: TrustListInputSchema,
    output: TrustListOutputSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const store = makeSqliteTrustGrantStore(deps.db);
        const grants = yield* store.list({
          ...(input.scope !== undefined ? { scope: input.scope } : {}),
          ...(input.scopeOwnerId !== undefined ? { scopeOwnerId: input.scopeOwnerId } : {}),
          ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
          ...(input.target !== undefined ? { target: input.target } : {}),
          ...(input.includeExpired !== undefined ? { includeExpired: input.includeExpired } : {}),
          ...(input.includeRevoked !== undefined ? { includeRevoked: input.includeRevoked } : {}),
        });
        const suggestions = mineTrustSuggestions(deps, grants);
        return {
          grants: grants.map(toWireGrant),
          count: grants.length,
          ...(suggestions.length > 0 ? { suggestions: [...suggestions] } : {}),
        };
      }),
  }),

  defineCortexOp({
    id: "trust.grant",
    summary: "Create or update a scoped TrustGrant with validation and deduplication.",
    effect: "write",
    input: TrustGrantInputOpSchema,
    output: TrustGrantOutputSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const store = makeSqliteTrustGrantStore(deps.db);
        const grant = yield* store
          .upsert({
            scope: input.scope,
            scopeOwnerId: input.scopeOwnerId,
            ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
            target: input.target,
            ...(input.effectCeiling !== undefined ? { effectCeiling: input.effectCeiling } : {}),
            ...(input.annotationsHash !== undefined
              ? { annotationsHash: input.annotationsHash }
              : {}),
            ...(input.mcpTrustMode !== undefined ? { mcpTrustMode: input.mcpTrustMode } : {}),
            ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
            ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
            ...(input.maxCalls !== undefined ? { maxCalls: input.maxCalls } : {}),
            ...(input.maxCost !== undefined ? { maxCost: input.maxCost } : {}),
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new CortexOpError({
                  message: err.message,
                  code: err.code,
                  protocolInvalidParams: true,
                }),
            ),
          );
        notifyMutated(deps, "trust", "grant", grant.id);
        return { grant: toWireGrant(grant) };
      }),
  }),

  defineCortexOp({
    id: "trust.revoke",
    summary: "Revoke a scoped TrustGrant by identifier.",
    effect: "write",
    input: TrustRevokeInputSchema,
    output: TrustRevokeOutputSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const store = makeSqliteTrustGrantStore(deps.db);
        const revoked = yield* store
          .revoke(input.id as TrustGrantId, input.reason)
          .pipe(
            Effect.mapError(
              (err) =>
                new CortexOpError({
                  message: err.message,
                  code: err.code,
                }),
            ),
          );
        if (revoked) notifyMutated(deps, "trust", "revoke", input.id);
        return { id: input.id, revoked };
      }),
  }),

  defineCortexOp({
    id: "trust.check",
    summary: "Dry-run a tool call against Safe Floor, active TrustGrants, and posture rules.",
    effect: "read",
    input: TrustCheckInputSchema,
    output: TrustCheckOutputSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const store = makeSqliteTrustGrantStore(deps.db);
        const args = (input.args ?? {}) as Record<string, unknown>;
        const split = splitMcpTool(input.toolName);
        const mcpServer = input.mcpServer ?? split?.server;
        const effect: ToolEffect = input.effect ?? "unknown";
        const matchInput = {
          toolName: input.toolName,
          arguments: args,
          agentId: input.agentId ?? "dry-run",
          sessionId: input.sessionId ?? "dry-run",
          effect,
          ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
          ...(input.botId !== undefined ? { botId: input.botId } : {}),
          ...(mcpServer !== undefined ? { mcpServer } : {}),
          ...(input.annotations !== undefined ? { annotations: input.annotations } : {}),
          ...(input.annotationsHash !== undefined
            ? { annotationsHash: input.annotationsHash }
            : {}),
        };

        const grantResult = yield* matchTrustGrant(store, matchInput);
        if (grantResult.kind === "rug-pull") {
          return {
            decision: "require-approval" as const,
            layer: "rug-pull" as const,
            reason: grantResult.reason,
            pauseReasonKind: grantResult.pauseReasonKind,
          };
        }

        const floor = checkSafeFloor(matchInput);
        if (floor.hit) {
          return {
            decision: "require-approval" as const,
            layer: "safe-floor" as const,
            reason: floor.reason,
            pauseReasonKind: floor.pauseReasonKind,
          };
        }
        if (grantResult.kind === "matched") {
          return {
            decision: "allow" as const,
            layer: "grant" as const,
            reason: `Authorized by ${grantResult.grant.scope} grant "${grantResult.grant.target}".`,
            matchedGrantId: grantResult.grant.id,
          };
        }
        if (grantResult.kind === "expired") {
          return {
            decision: "require-approval" as const,
            layer: "grant-expired" as const,
            reason: grantResult.reason,
            expiredGrantId: grantResult.grant.id,
            pauseReasonKind: grantResult.pauseReasonKind,
          };
        }

        const posture = resolvePosture(input.posture);
        const policy = resolvePosturePolicyConfig(posture, { allowWorkspaceWrites: true });
        const rule = policy.effects?.[effect];
        if (rule?.action === "deny") {
          return {
            decision: "deny" as const,
            layer: "posture" as const,
            reason: `Denied by "${posture}" posture for effect "${effect}".`,
          };
        }
        if (rule?.action === "allow") {
          return {
            decision: "allow" as const,
            layer: "posture" as const,
            reason: `Allowed by "${posture}" posture for effect "${effect}".`,
          };
        }
        const pauseKind = derivePauseReasonKind(matchInput);
        return {
          decision: "require-approval" as const,
          layer: "posture" as const,
          reason: `Requires approval under "${posture}" posture for effect "${effect}".`,
          pauseReasonKind: pauseKind,
        };
      }),
  }),

  defineCortexOp({
    id: "trust.workspaceCheck",
    summary: "Check whether a workspace root is trusted (symlink-safe, with $HOME session-only guard and .rax/mcp.json inspection).",
    effect: "read",
    input: WorkspaceTrustCheckInputSchema,
    output: WorkspaceTrustStatusWireSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const store = makeSqliteTrustGrantStore(deps.db);
        const status = yield* checkWorkspaceTrust(store, input.path, {
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
        });
        const mcp = inspectProjectMcpConfig(status.canonicalPath);
        return {
          canonicalPath: status.canonicalPath,
          isHomeDirectory: status.isHomeDirectory,
          trusted: status.trusted,
          persistence: status.persistence,
          ...(status.notice !== undefined ? { notice: status.notice } : {}),
          ...(status.grant !== undefined ? { grant: toWireGrant(status.grant) } : {}),
          hasProjectMcp: mcp.hasProjectMcp,
          projectMcpServers: mcp.projectMcpServers.map((s) => ({
            name: s.name,
            command: s.command,
            args: [...s.args],
          })),
          ...(mcp.parseError !== undefined ? { projectMcpParseError: mcp.parseError } : {}),
        };
      }),
  }),

  defineCortexOp({
    id: "trust.workspaceGrant",
    summary: "Grant workspace trust (persisted for normal folders; automatically session-only for $HOME).",
    effect: "write",
    input: WorkspaceTrustGrantInputSchema,
    output: WorkspaceTrustGrantOutputSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const store = makeSqliteTrustGrantStore(deps.db);
        const granted = yield* grantWorkspaceTrust(store, input.path, {
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          ...(input.sessionOnly !== undefined ? { sessionOnly: input.sessionOnly } : {}),
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
        }).pipe(
          Effect.mapError(
            (err) =>
              new CortexOpError({
                code: err.code,
                message: err.message,
                protocolInvalidParams: true,
              }),
          ),
        );
        notifyMutated(deps, "trust");
        const mcp = inspectProjectMcpConfig(granted.status.canonicalPath);
        return {
          grant: toWireGrant(granted.grant),
          status: {
            canonicalPath: granted.status.canonicalPath,
            isHomeDirectory: granted.status.isHomeDirectory,
            trusted: granted.status.trusted,
            persistence: granted.status.persistence,
            ...(granted.status.notice !== undefined ? { notice: granted.status.notice } : {}),
            grant: toWireGrant(granted.grant),
            hasProjectMcp: mcp.hasProjectMcp,
            projectMcpServers: mcp.projectMcpServers.map((s) => ({
              name: s.name,
              command: s.command,
              args: [...s.args],
            })),
            ...(mcp.parseError !== undefined ? { projectMcpParseError: mcp.parseError } : {}),
          },
        };
      }),
  }),

  defineCortexOp({
    id: "trust.workspaceList",
    summary: "List trusted workspace grants.",
    effect: "read",
    input: WorkspaceTrustListInputSchema,
    output: WorkspaceTrustListOutputSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const store = makeSqliteTrustGrantStore(deps.db);
        const workspaces = yield* listTrustedWorkspaces(store, {
          ...(input.includeExpired !== undefined ? { includeExpired: input.includeExpired } : {}),
          ...(input.includeRevoked !== undefined ? { includeRevoked: input.includeRevoked } : {}),
        });
        return {
          workspaces: workspaces.map(toWireGrant),
          count: workspaces.length,
        };
      }),
  }),

  defineCortexOp({
    id: "trust.workspaceRevoke",
    summary: "Revoke workspace trust by grant ID or workspace path.",
    effect: "write",
    input: WorkspaceTrustRevokeInputSchema,
    output: WorkspaceTrustRevokeOutputSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const store = makeSqliteTrustGrantStore(deps.db);
        const res = yield* revokeWorkspaceTrust(store, input.pathOrId, {
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        }).pipe(
          Effect.mapError(
            (err) =>
              new CortexOpError({
                code: err.code,
                message: err.message,
              }),
          ),
        );
        if (res.revoked) notifyMutated(deps, "trust");
        return {
          pathOrId: input.pathOrId,
          revoked: res.revoked,
          revokedIds: [...res.revokedIds],
        };
      }),
  }),
];

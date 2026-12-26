import { Schema } from "effect";
import { ulid } from "ulid";
import {
  TrustTargetSchema,
  validateTrustTarget,
  parseTrustTarget,
  canonicalizeWorkspaceRoot,
  normalizePathTrustTarget,
  MCPToolAnnotationsLikeSchema,
  computeMCPAnnotationsHash,
} from "./trust-target.js";
import type {
  ParsedTrustTarget,
  TrustTargetValidationResult,
  TrustTarget,
  NormalizePathTrustTargetResult,
  MCPToolAnnotationsLike,
} from "./trust-target.js";

/**
 * Unified Scoped TrustGrant & Anti-Spam Approval Batch schemas (Item 341, Wave A).
 *
 * Target validation, symlink-safe path normalization, and MCP annotations
 * hashing live in `./trust-target.ts` and are re-exported here so downstream
 * consumers have a single import surface.
 *
 * @module
 */

export {
  TrustTargetSchema,
  validateTrustTarget,
  parseTrustTarget,
  canonicalizeWorkspaceRoot,
  normalizePathTrustTarget,
  MCPToolAnnotationsLikeSchema,
  computeMCPAnnotationsHash,
};
export type {
  ParsedTrustTarget,
  TrustTargetValidationResult,
  TrustTarget,
  NormalizePathTrustTargetResult,
  MCPToolAnnotationsLike,
};

// ─── Branded ID & Enums ───

/** Branded identifier for a persisted or in-memory TrustGrant. */
export const TrustGrantId = Schema.String.pipe(Schema.brand("TrustGrantId"));
/** Branded identifier for a TrustGrant. */
export type TrustGrantId = typeof TrustGrantId.Type;

/** Generate a new sortable TrustGrantId (ULID). */
export const generateTrustGrantId = (): TrustGrantId => ulid() as TrustGrantId;

/** Scope lifetime and sharing boundary of a TrustGrant. */
export const TrustScopeSchema = Schema.Literal("session", "bot", "workspace", "global");
/** Scope lifetime and sharing boundary of a TrustGrant. */
export type TrustScope = typeof TrustScopeSchema.Type;

/** Maximum tool effect class a TrustGrant is permitted to authorize. */
export const TrustEffectCeilingSchema = Schema.Literal("read", "write");
/** Maximum tool effect class a TrustGrant is permitted to authorize. */
export type TrustEffectCeiling = typeof TrustEffectCeilingSchema.Type;

/** Trust posture applied to tools from an MCP server. */
export const MCPTrustModeSchema = Schema.Literal(
  "ask",
  "trust-hints",
  "read-only-server",
  "trust-all",
);
/** Trust posture applied to tools from an MCP server. */
export type MCPTrustMode = typeof MCPTrustModeSchema.Type;

/** Structured reason why a tool call paused for human approval. */
export const PauseReasonKindSchema = Schema.Literal(
  "mcp-untrusted-readonly-hint",
  "mcp-unannotated",
  "mcp-annotations-changed",
  "shell-unknown-runner",
  "grant-expired",
  "write",
  "destructive",
);
/** Structured reason why a tool call paused for human approval. */
export type PauseReasonKind = typeof PauseReasonKindSchema.Type;

// ─── Core TrustGrant & Approval Batch Schemas ───

/** A scoped, bounded permission grant authorizing matching tool calls. */
export const TrustGrantSchema = Schema.Struct({
  /** Globally unique grant identifier. */
  id: TrustGrantId,
  /** Lifetime and sharing scope (`session`, `bot`, `workspace`, or `global`). */
  scope: TrustScopeSchema,
  /** Owner identifier within `scope` (session id, agent/bot id, etc.). */
  scopeOwnerId: Schema.String,
  /** Canonical workspace root path. Required for `workspace` scope; absent otherwise. */
  workspaceRoot: Schema.optional(Schema.String),
  /** Validated canonical target pattern (`mcp:...`, `shell:...`, `path:...`, or `tool:...`). */
  target: TrustTargetSchema,
  /** Maximum effect class (`read` or `write`) allowed under this grant. Absent means unconstrained by ceiling. */
  effectCeiling: Schema.optional(TrustEffectCeilingSchema),
  /** SHA-256 digest from {@link computeMCPAnnotationsHash} pinning MCP tool annotations. Absent for non-MCP grants. */
  annotationsHash: Schema.optional(Schema.String),
  /** MCP trust posture associated with this grant, when applicable. Absent for non-MCP grants. */
  mcpTrustMode: Schema.optional(MCPTrustModeSchema),
  /** Creation timestamp in epoch milliseconds. */
  createdAt: Schema.Number,
  /** Last update or usage timestamp in epoch milliseconds. Absent until mutated. */
  updatedAt: Schema.optional(Schema.Number),
  /** Expiration timestamp in epoch milliseconds. Absent when the grant has no TTL. */
  expiresAt: Schema.optional(Schema.Number),
  /** Maximum number of tool calls authorized by this grant. Absent when unlimited. */
  maxCalls: Schema.optional(Schema.Number),
  /** Maximum cumulative cost (USD) authorized by this grant. Absent when unlimited. */
  maxCost: Schema.optional(Schema.Number),
  /** Number of tool calls matched and consumed against this grant so far. */
  callsUsed: Schema.Number,
  /** Cumulative cost consumed against this grant so far (12-sig-fig normalized). */
  costUsed: Schema.Number,
  /** Revocation timestamp in epoch milliseconds. Absent while not revoked. */
  revokedAt: Schema.optional(Schema.Number),
  /** Human- or policy-supplied rationale for creation or revocation. Absent when unstated. */
  reason: Schema.optional(Schema.String),
});
/** A scoped, bounded permission grant. */
export type TrustGrant = typeof TrustGrantSchema.Type;

/** Input payload for creating or updating a TrustGrant via `TrustGrantStore.upsert`. */
export const TrustGrantInputSchema = Schema.Struct({
  /** Optional caller-supplied id; generated automatically on create when absent. */
  id: Schema.optional(TrustGrantId),
  /** Lifetime and sharing scope. */
  scope: TrustScopeSchema,
  /** Owner identifier within `scope`. */
  scopeOwnerId: Schema.String,
  /** Workspace root path; required for `workspace` scope and used to normalize `path:` targets. */
  workspaceRoot: Schema.optional(Schema.String),
  /** Target string validated and canonicalized on upsert. */
  target: TrustTargetSchema,
  /** Optional maximum effect class ceiling. */
  effectCeiling: Schema.optional(TrustEffectCeilingSchema),
  /** Optional MCP annotations hash snapshot. */
  annotationsHash: Schema.optional(Schema.String),
  /** Optional MCP trust posture. */
  mcpTrustMode: Schema.optional(MCPTrustModeSchema),
  /** Optional absolute expiration timestamp (epoch ms). Takes precedence over `ttlMs`. */
  expiresAt: Schema.optional(Schema.Number),
  /** Optional relative TTL in milliseconds; converted to `now + ttlMs` when `expiresAt` is absent. */
  ttlMs: Schema.optional(Schema.Number),
  /** Optional maximum call count budget (non-negative integer). */
  maxCalls: Schema.optional(Schema.Number),
  /** Optional maximum cumulative cost budget (non-negative finite number). */
  maxCost: Schema.optional(Schema.Number),
  /** Optional human-readable reason. */
  reason: Schema.optional(Schema.String),
});
/** Input payload for creating or updating a TrustGrant. */
export type TrustGrantInput = typeof TrustGrantInputSchema.Type;

/** Query filter for `TrustGrantStore.list`. */
export const TrustGrantFilterSchema = Schema.Struct({
  /** Restrict to grants of a single scope. Absent matches all scopes. */
  scope: Schema.optional(TrustScopeSchema),
  /** Restrict to grants owned by a specific owner id. Absent matches all owners. */
  scopeOwnerId: Schema.optional(Schema.String),
  /** Restrict to grants bound to this workspace root (canonicalized before matching). Absent matches all workspaces. */
  workspaceRoot: Schema.optional(Schema.String),
  /** Restrict to grants with this exact canonical target. Absent matches all targets. */
  target: Schema.optional(Schema.String),
  /** Include grants that are expired by TTL, `maxCalls`, or `maxCost`. Defaults to `false`. */
  includeExpired: Schema.optional(Schema.Boolean),
  /** Include revoked grants. Defaults to `false`. */
  includeRevoked: Schema.optional(Schema.Boolean),
  /** Reference timestamp in epoch ms for TTL checks. Defaults to `Date.now()`. */
  now: Schema.optional(Schema.Number),
});
/** Query filter for `TrustGrantStore.list`. */
export type TrustGrantFilter = typeof TrustGrantFilterSchema.Type;

/** Why `TrustGrantStore.recordUsage` declined to authorize a call against a grant. */
export const TrustGrantUsageFailureReasonSchema = Schema.Literal(
  "ttl",
  "max-calls",
  "max-cost",
  "revoked",
  "not-found",
);
/** Why `TrustGrantStore.recordUsage` declined to authorize a call against a grant. */
export type TrustGrantUsageFailureReason = typeof TrustGrantUsageFailureReasonSchema.Type;

/** Atomic outcome of `TrustGrantStore.recordUsage`. */
export const TrustGrantUsageResultSchema = Schema.Union(
  Schema.Struct({
    ok: Schema.Literal(true),
    /** Updated grant reflecting the incremented usage counters. */
    grant: TrustGrantSchema,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    /** Deterministic reason why usage could not be recorded. */
    reason: TrustGrantUsageFailureReasonSchema,
    /** Snapshot of the existing grant when found; absent for `"not-found"`. */
    grant: Schema.optional(TrustGrantSchema),
  }),
);
/** Atomic outcome of `TrustGrantStore.recordUsage`. */
export type TrustGrantUsageResult = typeof TrustGrantUsageResultSchema.Type;

/** Ledger / audit event union emitted for TrustGrant lifecycle transitions. */
export const TrustGrantEventSchema = Schema.Union(
  Schema.Struct({
    kind: Schema.Literal("grant-created"),
    grantId: TrustGrantId,
    scope: TrustScopeSchema,
    scopeOwnerId: Schema.String,
    target: TrustTargetSchema,
    workspaceRoot: Schema.optional(Schema.String),
    at: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("grant-matched"),
    grantId: TrustGrantId,
    scope: TrustScopeSchema,
    target: TrustTargetSchema,
    toolName: Schema.String,
    callsUsed: Schema.Number,
    costUsed: Schema.Number,
    at: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("grant-expired"),
    grantId: TrustGrantId,
    scope: TrustScopeSchema,
    target: TrustTargetSchema,
    reason: Schema.Literal("ttl", "max-calls", "max-cost"),
    at: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("grant-revoked"),
    grantId: TrustGrantId,
    scope: TrustScopeSchema,
    target: TrustTargetSchema,
    reason: Schema.optional(Schema.String),
    at: Schema.Number,
  }),
);
/** Ledger / audit event union for TrustGrant lifecycle transitions. */
export type TrustGrantEvent = typeof TrustGrantEventSchema.Type;

/** Per-grant usage tally carried on {@link TrustGrantReceiptSummary}. */
export const TrustGrantReceiptUsageSchema = Schema.Struct({
  /** Id of the grant that authorized one or more calls during the run. */
  grantId: Schema.String,
  /** Scope of the grant. */
  scope: TrustScopeSchema,
  /** Canonical target of the grant. */
  target: Schema.String,
  /** Number of tool calls matched by this grant during the run. */
  matchCount: Schema.Number,
});
/** Per-grant usage tally carried on {@link TrustGrantReceiptSummary}. */
export type TrustGrantReceiptUsage = typeof TrustGrantReceiptUsageSchema.Type;

/**
 * Summary of TrustGrant activity during a run, attached additively to
 * `TrustReceipt.trustGrants` when at least one grant event occurred.
 */
export const TrustGrantReceiptSummarySchema = Schema.Struct({
  /** Number of grants created or revived during the run. */
  created: Schema.Number,
  /** Total number of tool calls authorized via a TrustGrant during the run. */
  matched: Schema.Number,
  /** Number of grant expirations encountered during the run. */
  expired: Schema.Number,
  /** Number of grants revoked during the run. */
  revoked: Schema.Number,
  /** Per-grant match breakdown for every grant used during the run. */
  grantsUsed: Schema.Array(TrustGrantReceiptUsageSchema),
});
/** Summary of TrustGrant activity carried on `TrustReceipt.trustGrants`. */
export type TrustGrantReceiptSummary = typeof TrustGrantReceiptSummarySchema.Type;

/**
 * Optional grant instruction carried on `HumanGateAnswer.grant` and
 * `ApprovalDecision.grant` when a human approves a tool call and elects to
 * remember the approval as a scoped TrustGrant.
 */
export const TrustGrantApprovalPayloadSchema = Schema.Struct({
  /** Target lifetime scope for the remembered grant. */
  scope: TrustScopeSchema,
  /** Optional explicit scope owner id; defaulted by the runtime from run/session/bot context when absent. */
  scopeOwnerId: Schema.optional(Schema.String),
  /** Optional workspace root path for workspace-scoped or path-targeted grants. */
  workspaceRoot: Schema.optional(Schema.String),
  /** Validated target pattern to grant. */
  target: TrustTargetSchema,
  /** Optional maximum effect class ceiling. */
  effectCeiling: Schema.optional(TrustEffectCeilingSchema),
  /** Optional MCP annotations hash pinning the approved tool metadata. */
  annotationsHash: Schema.optional(Schema.String),
  /** Optional MCP trust posture to record alongside the grant. */
  mcpTrustMode: Schema.optional(MCPTrustModeSchema),
  /** Optional absolute expiration timestamp (epoch ms). */
  expiresAt: Schema.optional(Schema.Number),
  /** Optional relative TTL in milliseconds. */
  ttlMs: Schema.optional(Schema.Number),
  /** Optional maximum call count budget. */
  maxCalls: Schema.optional(Schema.Number),
  /** Optional maximum cumulative cost budget. */
  maxCost: Schema.optional(Schema.Number),
  /** Optional rationale supplied by the approver. */
  reason: Schema.optional(Schema.String),
});
/** Optional grant instruction carried on an approval response. */
export type TrustGrantApprovalPayload = typeof TrustGrantApprovalPayloadSchema.Type;

/** One paused tool call awaiting human approval inside a {@link PendingApprovalBatch}. */
export const PendingApprovalItemSchema = Schema.Struct({
  /** Unique approval gate id for this item. */
  gateId: Schema.String,
  /** Provider/kernel tool call id. Absent when not correlated to a specific toolCallId. */
  toolCallId: Schema.optional(Schema.String),
  /** Name of the tool awaiting approval. */
  toolName: Schema.String,
  /** Raw arguments proposed for the tool call. */
  args: Schema.Unknown,
  /** Classified tool effect (e.g. `"read"`, `"write"`, `"destructive"`). Absent when unknown. */
  effect: Schema.optional(Schema.String),
  /** Human-readable explanation of why approval is required. Absent when unstated. */
  reason: Schema.optional(Schema.String),
  /** Structured pause reason kind for UI grouping and suggested grant scopes. Absent when legacy/unclassified. */
  pauseReasonKind: Schema.optional(PauseReasonKindSchema),
  /** Id of an expired grant that triggered re-approval (`pauseReasonKind: "grant-expired"`). Absent otherwise. */
  expiredGrantId: Schema.optional(Schema.String),
  /** Calls already consumed on `expiredGrantId`. Absent when not applicable. */
  callsUsed: Schema.optional(Schema.Number),
  /** Call limit on `expiredGrantId`. Absent when not applicable. */
  maxCalls: Schema.optional(Schema.Number),
});
/** One paused tool call awaiting human approval. */
export type PendingApprovalItem = typeof PendingApprovalItemSchema.Type;

/**
 * Batch of approval-gated tool calls collected within a single kernel
 * iteration so hosts can present one anti-spam prompt instead of N sequential
 * popups.
 */
export const PendingApprovalBatchSchema = Schema.Struct({
  /** Unique identifier for this approval batch. */
  batchId: Schema.String,
  /** Kernel iteration number during which the batch was collected. */
  iteration: Schema.Number,
  /** Ordered list of tool calls awaiting approval in this batch. */
  items: Schema.Array(PendingApprovalItemSchema),
});
/** Batch of approval-gated tool calls collected within one kernel iteration. */
export type PendingApprovalBatch = typeof PendingApprovalBatchSchema.Type;

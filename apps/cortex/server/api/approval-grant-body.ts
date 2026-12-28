/**
 * Shared Elysia request-body schemas for optional `grant` and
 * `batchItemDecisions` payloads on chat and run approval endpoints.
 */
import { t } from "elysia";
import type { TrustGrantApprovalPayload } from "@reactive-agents/core";

/** Elysia schema matching `@reactive-agents/core` `TrustGrantApprovalPayload`. */
export const ApprovalGrantBodySchema = t.Object({
  scope: t.Union([
    t.Literal("session"),
    t.Literal("bot"),
    t.Literal("workspace"),
    t.Literal("global"),
  ]),
  scopeOwnerId: t.Optional(t.String()),
  workspaceRoot: t.Optional(t.String()),
  target: t.String(),
  effectCeiling: t.Optional(t.Union([t.Literal("read"), t.Literal("write")])),
  annotationsHash: t.Optional(t.String()),
  mcpTrustMode: t.Optional(
    t.Union([
      t.Literal("ask"),
      t.Literal("trust-hints"),
      t.Literal("read-only-server"),
      t.Literal("trust-all"),
    ]),
  ),
  expiresAt: t.Optional(t.Number()),
  ttlMs: t.Optional(t.Number()),
  maxCalls: t.Optional(t.Number()),
  maxCost: t.Optional(t.Number()),
  reason: t.Optional(t.String()),
});

/** Elysia schema for per-item batch decisions in a `PendingApprovalBatch`. */
export const BatchItemDecisionsSchema = t.Record(
  t.String(),
  t.Object({
    approve: t.Boolean(),
    reason: t.Optional(t.String()),
  }),
);

/** Optional approval action options parsed from HTTP approve route bodies. */
export interface ParsedApprovalOpts {
  readonly grant?: TrustGrantApprovalPayload;
  readonly grants?: readonly TrustGrantApprovalPayload[];
  readonly batchItemDecisions?: Readonly<
    Record<string, { readonly approve: boolean; readonly reason?: string }>
  >;
}

/** Extract `grant`, `grants`, and `batchItemDecisions` from a validated route body when present. */
export function extractApprovalOpts(
  body?:
    | {
        readonly grant?: TrustGrantApprovalPayload;
        readonly grants?: readonly TrustGrantApprovalPayload[];
        readonly batchItemDecisions?: Readonly<
          Record<string, { readonly approve: boolean; readonly reason?: string }>
        >;
      }
    | null,
): ParsedApprovalOpts | undefined {
  const hasGrants = Array.isArray(body?.grants) && body.grants.length > 0;
  if (!body || (body.grant === undefined && !hasGrants && body.batchItemDecisions === undefined)) {
    return undefined;
  }
  return {
    ...(body.grant !== undefined ? { grant: body.grant } : {}),
    ...(hasGrants ? { grants: body.grants } : {}),
    ...(body.batchItemDecisions !== undefined
      ? { batchItemDecisions: body.batchItemDecisions }
      : {}),
  };
}

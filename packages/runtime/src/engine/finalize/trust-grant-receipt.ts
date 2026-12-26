/**
 * trust-grant-receipt.ts — pure RunLedger -> TrustGrantReceiptSummary mapper.
 *
 * Scans `grant-created`, `grant-matched`, `grant-expired`, and `grant-revoked`
 * ledger entries and produces an additive summary for `TrustReceipt.trustGrants`.
 * Returns `undefined` when all four counts are zero so ordinary receipts without
 * TrustGrant activity remain byte-identical.
 */
import type {
  TrustGrantReceiptSummary,
  TrustGrantReceiptUsage,
  TrustScope,
} from "@reactive-agents/core";

const TRUST_SCOPES: ReadonlySet<string> = new Set([
  "session",
  "bot",
  "workspace",
  "global",
]);

const isTrustScope = (v: unknown): v is TrustScope =>
  typeof v === "string" && TRUST_SCOPES.has(v);

export interface GrantLedgerEntryLike {
  readonly kind: string;
  readonly grantId?: unknown;
  readonly scope?: unknown;
  readonly target?: unknown;
}

/**
 * Derive {@link TrustGrantReceiptSummary} from a run's append-only ledger.
 * Returns `undefined` when no grant activity occurred in the run.
 */
export function trustGrantReceiptSummaryOf(
  ledger: ReadonlyArray<GrantLedgerEntryLike> | undefined,
): TrustGrantReceiptSummary | undefined {
  if (!ledger || ledger.length === 0) return undefined;

  let created = 0;
  let matched = 0;
  let expired = 0;
  let revoked = 0;

  const usageByGrant = new Map<
    string,
    { readonly grantId: string; readonly scope: TrustScope; readonly target: string; matchCount: number }
  >();

  for (const entry of ledger) {
    const kind = entry.kind;
    if (kind === "grant-created") {
      created += 1;
    } else if (kind === "grant-matched") {
      matched += 1;
      const grantId = typeof entry.grantId === "string" ? entry.grantId : undefined;
      const scope = isTrustScope(entry.scope) ? entry.scope : undefined;
      const target = typeof entry.target === "string" ? entry.target : undefined;
      if (grantId !== undefined && scope !== undefined && target !== undefined) {
        const existing = usageByGrant.get(grantId);
        if (existing !== undefined) {
          existing.matchCount += 1;
        } else {
          usageByGrant.set(grantId, { grantId, scope, target, matchCount: 1 });
        }
      }
    } else if (kind === "grant-expired") {
      expired += 1;
    } else if (kind === "grant-revoked") {
      revoked += 1;
    }
  }

  if (created === 0 && matched === 0 && expired === 0 && revoked === 0) {
    return undefined;
  }

  const grantsUsed: TrustGrantReceiptUsage[] = [...usageByGrant.values()].map(
    ({ grantId, scope, target, matchCount }) => ({
      grantId,
      scope,
      target,
      matchCount,
    }),
  );

  return {
    created,
    matched,
    expired,
    revoked,
    grantsUsed,
  };
}

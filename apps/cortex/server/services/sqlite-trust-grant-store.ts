/**
 * SQLite-backed implementation of Wave A's `@reactive-agents/core`
 * `TrustGrantStore` Effect-TS service for Cortex (`cortex_trust_grants`).
 *
 * Parity invariants with `makeTrustGrantStore`:
 * - Canonicalizes `workspaceRoot` and `path:` targets before persisting.
 * - Rejects bare shell interpreters and unanchored wildcards via `validateTrustTarget`.
 * - Deduplicates on `(scope, scopeOwnerId, workspaceRoot, target)` inside a SQLite transaction.
 * - Revives revoked, TTL-expired, or budget-exhausted grants on upsert (clearing `revokedAt`
 *   and resetting `callsUsed`/`costUsed`).
 * - Atomic `recordUsage` checks revocation, TTL, `maxCalls`, and `maxCost` inside one transaction.
 */
import { Effect, Layer, Option } from "effect";
import {
  TrustGrantError,
  TrustGrantStore,
  WORKSPACE_TRUST_TARGET,
  canonicalizeWorkspaceRoot,
  generateTrustGrantId,
  normalizePathTrustTarget,
  validateTrustTarget,
  type MCPTrustMode,
  type TrustEffectCeiling,
  type TrustGrant,
  type TrustGrantFilter,
  type TrustGrantId,
  type TrustGrantInput,
  type TrustGrantStoreService,
  type TrustGrantUsageResult,
  type TrustScope,
} from "@reactive-agents/core";
import type { CortexDb } from "../db/toolset-queries.js";

interface RawGrantRow {
  readonly id: string;
  readonly scope: string;
  readonly scope_owner_id: string;
  readonly workspace_root: string;
  readonly target: string;
  readonly effect_ceiling: string | null;
  readonly annotations_hash: string | null;
  readonly mcp_trust_mode: string | null;
  readonly created_at: number;
  readonly updated_at: number | null;
  readonly expires_at: number | null;
  readonly max_calls: number | null;
  readonly max_cost: number | null;
  readonly calls_used: number;
  readonly cost_used: number;
  readonly revoked_at: number | null;
  readonly reason: string | null;
}

const SELECT_COLS =
  "id, scope, scope_owner_id, workspace_root, target, effect_ceiling, annotations_hash, mcp_trust_mode, created_at, updated_at, expires_at, max_calls, max_cost, calls_used, cost_used, revoked_at, reason";

const normalizeCost = (value: number): number =>
  value === 0 ? 0 : Number(value.toPrecision(12));

const isGrantExpiredOrExhausted = (grant: TrustGrant, now: number): boolean => {
  if (grant.expiresAt !== undefined && grant.expiresAt <= now) return true;
  if (grant.maxCalls !== undefined && grant.callsUsed >= grant.maxCalls) return true;
  if (grant.maxCost !== undefined && grant.costUsed >= grant.maxCost) return true;
  return false;
};

const rowToGrant = (r: RawGrantRow): TrustGrant => ({
  id: r.id as TrustGrantId,
  scope: r.scope as TrustScope,
  scopeOwnerId: r.scope_owner_id,
  ...(r.workspace_root.length > 0 ? { workspaceRoot: r.workspace_root } : {}),
  target: r.target,
  ...(r.effect_ceiling !== null ? { effectCeiling: r.effect_ceiling as TrustEffectCeiling } : {}),
  ...(r.annotations_hash !== null ? { annotationsHash: r.annotations_hash } : {}),
  ...(r.mcp_trust_mode !== null ? { mcpTrustMode: r.mcp_trust_mode as MCPTrustMode } : {}),
  createdAt: r.created_at,
  ...(r.updated_at !== null ? { updatedAt: r.updated_at } : {}),
  ...(r.expires_at !== null ? { expiresAt: r.expires_at } : {}),
  ...(r.max_calls !== null ? { maxCalls: r.max_calls } : {}),
  ...(r.max_cost !== null ? { maxCost: r.max_cost } : {}),
  callsUsed: r.calls_used,
  costUsed: r.cost_used,
  ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
  ...(r.reason !== null ? { reason: r.reason } : {}),
});

const validateBudgets = (
  input: TrustGrantInput,
): Effect.Effect<void, TrustGrantError> => {
  if (
    input.maxCalls !== undefined &&
    (!Number.isFinite(input.maxCalls) ||
      input.maxCalls < 0 ||
      !Number.isInteger(input.maxCalls))
  ) {
    return Effect.fail(
      new TrustGrantError({
        code: "invalid-budget",
        message: `maxCalls must be a finite non-negative integer (got ${String(input.maxCalls)})`,
        target: input.target,
      }),
    );
  }
  if (
    input.maxCost !== undefined &&
    (!Number.isFinite(input.maxCost) || input.maxCost < 0)
  ) {
    return Effect.fail(
      new TrustGrantError({
        code: "invalid-budget",
        message: `maxCost must be a finite non-negative number (got ${String(input.maxCost)})`,
        target: input.target,
      }),
    );
  }
  if (input.expiresAt !== undefined && !Number.isFinite(input.expiresAt)) {
    return Effect.fail(
      new TrustGrantError({
        code: "invalid-budget",
        message: `expiresAt must be a finite timestamp (got ${String(input.expiresAt)})`,
        target: input.target,
      }),
    );
  }
  if (
    input.ttlMs !== undefined &&
    (!Number.isFinite(input.ttlMs) || input.ttlMs < 0)
  ) {
    return Effect.fail(
      new TrustGrantError({
        code: "invalid-budget",
        message: `ttlMs must be a finite non-negative duration (got ${String(input.ttlMs)})`,
        target: input.target,
      }),
    );
  }
  return Effect.void;
};

const resolveWorkspaceAndTarget = (
  input: TrustGrantInput,
): Effect.Effect<
  { readonly canonicalWorkspaceRoot: string | undefined; readonly canonicalTarget: string },
  TrustGrantError
> =>
  Effect.gen(function* () {
    let canonicalWorkspaceRoot: string | undefined;

    if (input.workspaceRoot !== undefined && input.workspaceRoot.trim().length > 0) {
      const canonical = canonicalizeWorkspaceRoot(input.workspaceRoot);
      if (canonical.length === 0) {
        return yield* Effect.fail(
          new TrustGrantError({
            code: "invalid-workspace",
            message: `Invalid workspaceRoot "${input.workspaceRoot}"`,
            target: input.target,
          }),
        );
      }
      canonicalWorkspaceRoot = canonical;
    } else if (input.scope === "workspace") {
      return yield* Effect.fail(
        new TrustGrantError({
          code: "invalid-workspace",
          message: 'TrustGrant with scope "workspace" requires a non-empty workspaceRoot',
          target: input.target,
        }),
      );
    }

    let candidateTarget = input.target;
    if (input.target.startsWith("path:")) {
      const rest = input.target.slice("path:".length);
      const colonIdx = rest.indexOf(":");
      if (colonIdx === -1) {
        return yield* Effect.fail(
          new TrustGrantError({
            code: "invalid-target",
            message: 'Path target must have the form "path:<tool>:<glob>"',
            target: input.target,
          }),
        );
      }
      const tool = rest.slice(0, colonIdx);
      const rawGlob = rest.slice(colonIdx + 1);
      if (canonicalWorkspaceRoot !== undefined) {
        const normalized = normalizePathTrustTarget(rawGlob, canonicalWorkspaceRoot);
        if (!normalized.ok) {
          return yield* Effect.fail(
            new TrustGrantError({
              code: "invalid-target",
              message: normalized.reason,
              target: input.target,
            }),
          );
        }
        canonicalWorkspaceRoot = normalized.workspaceRoot;
        candidateTarget = `path:${tool}:${normalized.normalizedGlob}`;
      }
    }

    const validated = validateTrustTarget(candidateTarget);
    if (!validated.ok) {
      return yield* Effect.fail(
        new TrustGrantError({
          code: "invalid-target",
          message: validated.reason,
          target: input.target,
        }),
      );
    }

    if (validated.parsed.kind === "shell-exact" && input.scope !== "session") {
      return yield* Effect.fail(
        new TrustGrantError({
          code: "invalid-target",
          message: `Exact shell command targets ("shell-exact:") are restricted to "session" scope (got "${input.scope}")`,
          target: input.target,
        }),
      );
    }

    return {
      canonicalWorkspaceRoot,
      canonicalTarget: validated.parsed.canonical,
    };
  });

const ephemeralWorkspaceGrantsByDb = new WeakMap<CortexDb, Map<TrustGrantId, TrustGrant>>();
const prunedEphemeralWorkspaceDbs = new WeakSet<CortexDb>();

const getEphemeralWorkspaceGrants = (db: CortexDb): Map<TrustGrantId, TrustGrant> => {
  let map = ephemeralWorkspaceGrantsByDb.get(db);
  if (!map) {
    map = new Map<TrustGrantId, TrustGrant>();
    ephemeralWorkspaceGrantsByDb.set(db, map);
  }
  return map;
};

const prunePersistedSessionWorkspaceGrantsOnce = (db: CortexDb): void => {
  if (prunedEphemeralWorkspaceDbs.has(db)) return;
  prunedEphemeralWorkspaceDbs.add(db);
  try {
    db.prepare(
      `DELETE FROM cortex_trust_grants WHERE scope = 'session' AND target = ?`,
    ).run(WORKSPACE_TRUST_TARGET);
  } catch {
    /* ignore if schema not yet initialized on a bare handle */
  }
};

const isEphemeralWorkspaceGrant = (scope: TrustScope, target: string): boolean =>
  scope === "session" && target === WORKSPACE_TRUST_TARGET;

/**
 * True for grants this store keeps in memory only (session-scoped workspace trust,
 * e.g. `$HOME` or `sessionOnly`). They never reach `cortex_trust_grants` and vanish
 * on Cortex restart; the wire layer flags them `ephemeral: true` so Settings can say so.
 */
export const isEphemeralTrustGrant = (grant: Pick<TrustGrant, "scope" | "target">): boolean =>
  isEphemeralWorkspaceGrant(grant.scope, grant.target);

/** Construct a SQLite-backed {@link TrustGrantStoreService} over the Cortex database. */
export function makeSqliteTrustGrantStore(db: CortexDb): TrustGrantStoreService {
  prunePersistedSessionWorkspaceGrantsOnce(db);
  const ephemeral = getEphemeralWorkspaceGrants(db);

  const upsertEphemeral = (
    input: TrustGrantInput,
    canonicalWorkspaceRoot: string | undefined,
    canonicalTarget: string,
    now: number,
    effectiveExpiresAt: number | undefined,
  ): TrustGrant => {
    let existing: TrustGrant | undefined;
    for (const candidate of ephemeral.values()) {
      if (
        candidate.scope === input.scope &&
        candidate.scopeOwnerId === input.scopeOwnerId &&
        (candidate.workspaceRoot ?? "") === (canonicalWorkspaceRoot ?? "") &&
        candidate.target === canonicalTarget
      ) {
        existing = candidate;
        break;
      }
    }

    if (existing !== undefined) {
      const wasRevoked = existing.revokedAt !== undefined;
      const wasExpiredByTtl = existing.expiresAt !== undefined && existing.expiresAt <= now;
      const wasExhaustedByCalls =
        existing.maxCalls !== undefined && existing.callsUsed >= existing.maxCalls;
      const wasExhaustedByCost =
        existing.maxCost !== undefined && existing.costUsed >= existing.maxCost;
      const reviving =
        wasRevoked || wasExpiredByTtl || wasExhaustedByCalls || wasExhaustedByCost;

      const nextExpiresAt =
        effectiveExpiresAt !== undefined
          ? effectiveExpiresAt
          : reviving && wasExpiredByTtl
            ? undefined
            : existing.expiresAt;
      const nextMaxCalls =
        input.maxCalls !== undefined
          ? input.maxCalls
          : reviving && wasExhaustedByCalls
            ? undefined
            : existing.maxCalls;
      const nextMaxCost =
        input.maxCost !== undefined
          ? input.maxCost
          : reviving && wasExhaustedByCost
            ? undefined
            : existing.maxCost;
      const nextEffectCeiling = input.effectCeiling ?? existing.effectCeiling;
      const nextAnnotationsHash = input.annotationsHash ?? existing.annotationsHash;
      const nextMcpTrustMode = input.mcpTrustMode ?? existing.mcpTrustMode;
      const nextReason =
        input.reason !== undefined ? input.reason : reviving ? undefined : existing.reason;
      const nextCallsUsed = reviving ? 0 : existing.callsUsed;
      const nextCostUsed = reviving ? 0 : existing.costUsed;

      const updated: TrustGrant = {
        id: existing.id,
        scope: existing.scope,
        scopeOwnerId: existing.scopeOwnerId,
        ...(canonicalWorkspaceRoot !== undefined ? { workspaceRoot: canonicalWorkspaceRoot } : {}),
        target: canonicalTarget,
        ...(nextEffectCeiling !== undefined ? { effectCeiling: nextEffectCeiling } : {}),
        ...(nextAnnotationsHash !== undefined ? { annotationsHash: nextAnnotationsHash } : {}),
        ...(nextMcpTrustMode !== undefined ? { mcpTrustMode: nextMcpTrustMode } : {}),
        createdAt: existing.createdAt,
        updatedAt: now,
        ...(nextExpiresAt !== undefined ? { expiresAt: nextExpiresAt } : {}),
        ...(nextMaxCalls !== undefined ? { maxCalls: nextMaxCalls } : {}),
        ...(nextMaxCost !== undefined ? { maxCost: nextMaxCost } : {}),
        callsUsed: nextCallsUsed,
        costUsed: nextCostUsed,
        ...(nextReason !== undefined ? { reason: nextReason } : {}),
      };
      ephemeral.set(updated.id, updated);
      return updated;
    }

    const id = input.id ?? generateTrustGrantId();
    const created: TrustGrant = {
      id,
      scope: input.scope,
      scopeOwnerId: input.scopeOwnerId,
      ...(canonicalWorkspaceRoot !== undefined ? { workspaceRoot: canonicalWorkspaceRoot } : {}),
      target: canonicalTarget,
      ...(input.effectCeiling !== undefined ? { effectCeiling: input.effectCeiling } : {}),
      ...(input.annotationsHash !== undefined ? { annotationsHash: input.annotationsHash } : {}),
      ...(input.mcpTrustMode !== undefined ? { mcpTrustMode: input.mcpTrustMode } : {}),
      createdAt: now,
      ...(effectiveExpiresAt !== undefined ? { expiresAt: effectiveExpiresAt } : {}),
      ...(input.maxCalls !== undefined ? { maxCalls: input.maxCalls } : {}),
      ...(input.maxCost !== undefined ? { maxCost: input.maxCost } : {}),
      callsUsed: 0,
      costUsed: 0,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    };
    ephemeral.set(created.id, created);
    return created;
  };
  const upsertTx = db.transaction(
    (
      input: TrustGrantInput,
      canonicalWorkspaceRoot: string | undefined,
      canonicalTarget: string,
      now: number,
      effectiveExpiresAt: number | undefined,
    ): TrustGrant => {
      const wsCol = canonicalWorkspaceRoot ?? "";
      const existingRow = db
        .prepare(
          `SELECT ${SELECT_COLS} FROM cortex_trust_grants
           WHERE scope = ? AND scope_owner_id = ? AND workspace_root = ? AND target = ?`,
        )
        .get(input.scope, input.scopeOwnerId, wsCol, canonicalTarget) as RawGrantRow | null;

      if (existingRow !== null) {
        const existing = rowToGrant(existingRow);
        const wasRevoked = existing.revokedAt !== undefined;
        const wasExpiredByTtl = existing.expiresAt !== undefined && existing.expiresAt <= now;
        const wasExhaustedByCalls =
          existing.maxCalls !== undefined && existing.callsUsed >= existing.maxCalls;
        const wasExhaustedByCost =
          existing.maxCost !== undefined && existing.costUsed >= existing.maxCost;
        const reviving =
          wasRevoked || wasExpiredByTtl || wasExhaustedByCalls || wasExhaustedByCost;

        const nextExpiresAt =
          effectiveExpiresAt !== undefined
            ? effectiveExpiresAt
            : reviving && wasExpiredByTtl
              ? undefined
              : existing.expiresAt;
        const nextMaxCalls =
          input.maxCalls !== undefined
            ? input.maxCalls
            : reviving && wasExhaustedByCalls
              ? undefined
              : existing.maxCalls;
        const nextMaxCost =
          input.maxCost !== undefined
            ? input.maxCost
            : reviving && wasExhaustedByCost
              ? undefined
              : existing.maxCost;
        const nextEffectCeiling = input.effectCeiling ?? existing.effectCeiling;
        const nextAnnotationsHash = input.annotationsHash ?? existing.annotationsHash;
        const nextMcpTrustMode = input.mcpTrustMode ?? existing.mcpTrustMode;
        const nextReason =
          input.reason !== undefined ? input.reason : reviving ? undefined : existing.reason;
        const nextCallsUsed = reviving ? 0 : existing.callsUsed;
        const nextCostUsed = reviving ? 0 : existing.costUsed;

        db.prepare(
          `UPDATE cortex_trust_grants
           SET effect_ceiling = ?, annotations_hash = ?, mcp_trust_mode = ?,
               updated_at = ?, expires_at = ?, max_calls = ?, max_cost = ?,
               calls_used = ?, cost_used = ?, revoked_at = NULL, reason = ?
           WHERE id = ?`,
        ).run(
          nextEffectCeiling ?? null,
          nextAnnotationsHash ?? null,
          nextMcpTrustMode ?? null,
          now,
          nextExpiresAt ?? null,
          nextMaxCalls ?? null,
          nextMaxCost ?? null,
          nextCallsUsed,
          nextCostUsed,
          nextReason ?? null,
          existing.id,
        );

        return {
          id: existing.id,
          scope: existing.scope,
          scopeOwnerId: existing.scopeOwnerId,
          ...(canonicalWorkspaceRoot !== undefined
            ? { workspaceRoot: canonicalWorkspaceRoot }
            : {}),
          target: canonicalTarget,
          ...(nextEffectCeiling !== undefined ? { effectCeiling: nextEffectCeiling } : {}),
          ...(nextAnnotationsHash !== undefined ? { annotationsHash: nextAnnotationsHash } : {}),
          ...(nextMcpTrustMode !== undefined ? { mcpTrustMode: nextMcpTrustMode } : {}),
          createdAt: existing.createdAt,
          updatedAt: now,
          ...(nextExpiresAt !== undefined ? { expiresAt: nextExpiresAt } : {}),
          ...(nextMaxCalls !== undefined ? { maxCalls: nextMaxCalls } : {}),
          ...(nextMaxCost !== undefined ? { maxCost: nextMaxCost } : {}),
          callsUsed: nextCallsUsed,
          costUsed: nextCostUsed,
          ...(nextReason !== undefined ? { reason: nextReason } : {}),
        };
      }

      const id = input.id ?? generateTrustGrantId();
      db.prepare(
        `INSERT INTO cortex_trust_grants (
           id, scope, scope_owner_id, workspace_root, target,
           effect_ceiling, annotations_hash, mcp_trust_mode,
           created_at, updated_at, expires_at, max_calls, max_cost,
           calls_used, cost_used, revoked_at, reason
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0, 0, NULL, ?)`,
      ).run(
        id,
        input.scope,
        input.scopeOwnerId,
        wsCol,
        canonicalTarget,
        input.effectCeiling ?? null,
        input.annotationsHash ?? null,
        input.mcpTrustMode ?? null,
        now,
        effectiveExpiresAt ?? null,
        input.maxCalls ?? null,
        input.maxCost ?? null,
        input.reason ?? null,
      );

      return {
        id,
        scope: input.scope,
        scopeOwnerId: input.scopeOwnerId,
        ...(canonicalWorkspaceRoot !== undefined
          ? { workspaceRoot: canonicalWorkspaceRoot }
          : {}),
        target: canonicalTarget,
        ...(input.effectCeiling !== undefined ? { effectCeiling: input.effectCeiling } : {}),
        ...(input.annotationsHash !== undefined ? { annotationsHash: input.annotationsHash } : {}),
        ...(input.mcpTrustMode !== undefined ? { mcpTrustMode: input.mcpTrustMode } : {}),
        createdAt: now,
        ...(effectiveExpiresAt !== undefined ? { expiresAt: effectiveExpiresAt } : {}),
        ...(input.maxCalls !== undefined ? { maxCalls: input.maxCalls } : {}),
        ...(input.maxCost !== undefined ? { maxCost: input.maxCost } : {}),
        callsUsed: 0,
        costUsed: 0,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      };
    },
  );

  const recordUsageTx = db.transaction(
    (id: TrustGrantId, delta: number, now: number): TrustGrantUsageResult => {
      const row = db
        .prepare(`SELECT ${SELECT_COLS} FROM cortex_trust_grants WHERE id = ?`)
        .get(id) as RawGrantRow | null;
      if (row === null) {
        return { ok: false, reason: "not-found" };
      }
      const existing = rowToGrant(row);
      if (existing.revokedAt !== undefined) {
        return { ok: false, reason: "revoked", grant: existing };
      }
      if (existing.expiresAt !== undefined && existing.expiresAt <= now) {
        return { ok: false, reason: "ttl", grant: existing };
      }
      if (existing.maxCalls !== undefined && existing.callsUsed >= existing.maxCalls) {
        return { ok: false, reason: "max-calls", grant: existing };
      }
      const nextCost = normalizeCost(existing.costUsed + delta);
      if (
        existing.maxCost !== undefined &&
        (existing.costUsed >= existing.maxCost || (delta > 0 && nextCost > existing.maxCost))
      ) {
        return { ok: false, reason: "max-cost", grant: existing };
      }
      const nextCalls = existing.callsUsed + 1;
      db.prepare(
        `UPDATE cortex_trust_grants
         SET calls_used = ?, cost_used = ?, updated_at = ?
         WHERE id = ?`,
      ).run(nextCalls, nextCost, now, id);

      return {
        ok: true,
        grant: {
          ...existing,
          callsUsed: nextCalls,
          costUsed: nextCost,
          updatedAt: now,
        },
      };
    },
  );

  const upsert: TrustGrantStoreService["upsert"] = (input, nowArg) =>
    Effect.gen(function* () {
      yield* validateBudgets(input);
      const { canonicalWorkspaceRoot, canonicalTarget } =
        yield* resolveWorkspaceAndTarget(input);
      const now = nowArg ?? Date.now();
      const effectiveExpiresAt =
        input.expiresAt !== undefined
          ? input.expiresAt
          : input.ttlMs !== undefined
            ? now + input.ttlMs
            : undefined;
      return yield* Effect.sync(() =>
        isEphemeralWorkspaceGrant(input.scope, canonicalTarget)
          ? upsertEphemeral(input, canonicalWorkspaceRoot, canonicalTarget, now, effectiveExpiresAt)
          : upsertTx(input, canonicalWorkspaceRoot, canonicalTarget, now, effectiveExpiresAt),
      );
    });

  const list: TrustGrantStoreService["list"] = (filter?: TrustGrantFilter) =>
    Effect.sync(() => {
      const now = filter?.now ?? Date.now();
      const includeExpired = filter?.includeExpired ?? false;
      const includeRevoked = filter?.includeRevoked ?? false;
      const canonicalFilterWs =
        filter?.workspaceRoot !== undefined && filter.workspaceRoot.trim().length > 0
          ? canonicalizeWorkspaceRoot(filter.workspaceRoot)
          : undefined;

      const clauses: string[] = [];
      const params: Array<string | number> = [];

      if (filter?.scope !== undefined) {
        clauses.push("scope = ?");
        params.push(filter.scope);
      }
      if (filter?.scopeOwnerId !== undefined) {
        clauses.push("scope_owner_id = ?");
        params.push(filter.scopeOwnerId);
      }
      if (canonicalFilterWs !== undefined) {
        clauses.push("workspace_root = ?");
        params.push(canonicalFilterWs);
      }
      if (filter?.target !== undefined) {
        clauses.push("target = ?");
        params.push(filter.target);
      }
      if (!includeRevoked) {
        clauses.push("revoked_at IS NULL");
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = db
        .prepare(`SELECT ${SELECT_COLS} FROM cortex_trust_grants ${where} ORDER BY created_at DESC`)
        .all(...params) as RawGrantRow[];

      const out: TrustGrant[] = [];
      for (const r of rows) {
        const grant = rowToGrant(r);
        if (isEphemeralWorkspaceGrant(grant.scope, grant.target)) continue;
        if (!includeExpired && isGrantExpiredOrExhausted(grant, now)) continue;
        out.push(grant);
      }

      for (const grant of ephemeral.values()) {
        if (filter?.scope !== undefined && grant.scope !== filter.scope) continue;
        if (filter?.scopeOwnerId !== undefined && grant.scopeOwnerId !== filter.scopeOwnerId) continue;
        if (canonicalFilterWs !== undefined && (grant.workspaceRoot ?? "") !== canonicalFilterWs) continue;
        if (filter?.target !== undefined && grant.target !== filter.target) continue;
        if (!includeRevoked && grant.revokedAt !== undefined) continue;
        if (!includeExpired && isGrantExpiredOrExhausted(grant, now)) continue;
        out.push(grant);
      }

      out.sort((a, b) => b.createdAt - a.createdAt);
      return out;
    });

  const get: TrustGrantStoreService["get"] = (id) =>
    Effect.sync(() => {
      const mem = ephemeral.get(id);
      if (mem !== undefined) return Option.some(mem);
      const row = db
        .prepare(`SELECT ${SELECT_COLS} FROM cortex_trust_grants WHERE id = ?`)
        .get(id) as RawGrantRow | null;
      return row !== null ? Option.some(rowToGrant(row)) : Option.none();
    });

  const revoke: TrustGrantStoreService["revoke"] = (id, reason, nowArg) =>
    Effect.sync(() => {
      const now = nowArg ?? Date.now();
      const mem = ephemeral.get(id);
      if (mem !== undefined) {
        if (mem.revokedAt !== undefined) return false;
        ephemeral.set(id, {
          ...mem,
          revokedAt: now,
          updatedAt: now,
          ...(reason !== undefined ? { reason } : {}),
        });
        return true;
      }
      const r = db
        .prepare(
          `UPDATE cortex_trust_grants
           SET revoked_at = ?, updated_at = ?, reason = COALESCE(?, reason)
           WHERE id = ? AND revoked_at IS NULL`,
        )
        .run(now, now, reason ?? null, id);
      return r.changes > 0;
    });

  const recordUsage: TrustGrantStoreService["recordUsage"] = (id, costDeltaArg, nowArg) =>
    Effect.sync(() => {
      const now = nowArg ?? Date.now();
      const delta =
        costDeltaArg !== undefined && Number.isFinite(costDeltaArg) && costDeltaArg > 0
          ? costDeltaArg
          : 0;
      const mem = ephemeral.get(id);
      if (mem !== undefined) {
        if (mem.revokedAt !== undefined) return { ok: false, reason: "revoked", grant: mem };
        if (mem.expiresAt !== undefined && mem.expiresAt <= now) return { ok: false, reason: "ttl", grant: mem };
        if (mem.maxCalls !== undefined && mem.callsUsed >= mem.maxCalls) {
          return { ok: false, reason: "max-calls", grant: mem };
        }
        const nextCost = normalizeCost(mem.costUsed + delta);
        if (
          mem.maxCost !== undefined &&
          (mem.costUsed >= mem.maxCost || (delta > 0 && nextCost > mem.maxCost))
        ) {
          return { ok: false, reason: "max-cost", grant: mem };
        }
        const updated: TrustGrant = {
          ...mem,
          callsUsed: mem.callsUsed + 1,
          costUsed: nextCost,
          updatedAt: now,
        };
        ephemeral.set(id, updated);
        return { ok: true, grant: updated };
      }
      return recordUsageTx(id, delta, now);
    });

  const clear: NonNullable<TrustGrantStoreService["clear"]> = () =>
    Effect.sync(() => {
      ephemeral.clear();
      db.prepare("DELETE FROM cortex_trust_grants").run();
    });

  return { upsert, list, get, revoke, recordUsage, clear };
}

/** Effect Layer providing the SQLite-backed {@link TrustGrantStore} over `db`. */
export const SqliteTrustGrantStoreLive = (db: CortexDb): Layer.Layer<TrustGrantStore> =>
  Layer.succeed(TrustGrantStore, makeSqliteTrustGrantStore(db));

let installedDb: CortexDb | null = null;
let installedStore: TrustGrantStoreService | null = null;

/** Install (or clear with `null`) the process-level Cortex DB backing `TrustGrantStore`. */
export function useTrustGrantDatabase(db: CortexDb | null): void {
  installedDb = db;
  installedStore = db ? makeSqliteTrustGrantStore(db) : null;
}

/** Return the process-level SQLite `TrustGrantStoreService`, or `null` when not installed. */
export function getTrustGrantStore(): TrustGrantStoreService | null {
  return installedStore;
}

/** Return the process-level database currently bound to the `TrustGrantStore`, if any. */
export function getTrustGrantDatabase(): CortexDb | null {
  return installedDb;
}

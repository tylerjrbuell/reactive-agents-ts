import { Context, Data, Effect, Layer, Option, Ref } from "effect";
import {
  canonicalizeWorkspaceRoot,
  generateTrustGrantId,
  normalizePathTrustTarget,
  validateTrustTarget,
  type TrustGrant,
  type TrustGrantFilter,
  type TrustGrantId,
  type TrustGrantInput,
  type TrustGrantUsageResult,
} from "../types/trust-grant.js";

/**
 * In-memory Effect service and monotonic narrow-view wrapper for managing
 * scoped TrustGrants (Item 341, Wave A).
 *
 * @module
 */

/** Machine-readable error codes emitted by {@link TrustGrantError}. */
export type TrustGrantErrorCode =
  | "invalid-target"
  | "invalid-workspace"
  | "invalid-budget"
  | "narrowed-readonly";

/** Tagged failure produced by TrustGrant validation, store writes, or read-only narrow views. */
export class TrustGrantError extends Data.TaggedError("TrustGrantError")<{
  readonly message: string;
  readonly code: TrustGrantErrorCode;
  readonly target?: string;
}> {}

/** Service interface implemented by {@link TrustGrantStore}. */
export interface TrustGrantStoreService {
  /**
   * Validate, canonicalize, and insert or update a grant.
   * Deduplicates on `(scope, scopeOwnerId, canonicalWorkspaceRoot, canonicalTarget)`.
   * Reviving a revoked or exhausted grant clears `revokedAt` and resets usage counters.
   */
  readonly upsert: (
    input: TrustGrantInput,
    now?: number,
  ) => Effect.Effect<TrustGrant, TrustGrantError>;

  /**
   * List grants matching `filter`. By default excludes expired and revoked grants
   * unless `includeExpired` / `includeRevoked` are set to `true`.
   */
  readonly list: (
    filter?: TrustGrantFilter,
  ) => Effect.Effect<readonly TrustGrant[], never>;

  /** Look up a single grant by id. Returns `Option.none()` when absent or outside a narrow view. */
  readonly get: (id: TrustGrantId) => Effect.Effect<Option.Option<TrustGrant>, never>;

  /**
   * Revoke a grant by id. Returns `true` if the grant existed and transitioned
   * from active to revoked, or `false` if absent or already revoked.
   * Fails with `TrustGrantError({ code: "narrowed-readonly" })` on a narrowed view.
   */
  readonly revoke: (
    id: TrustGrantId,
    reason?: string,
    now?: number,
  ) => Effect.Effect<boolean, TrustGrantError>;

  /**
   * Atomically verify grant validity (not revoked, TTL not passed, `maxCalls` and
   * `maxCost` not exceeded) and increment `callsUsed` + `costUsed`.
   */
  readonly recordUsage: (
    id: TrustGrantId,
    costDelta?: number,
    now?: number,
  ) => Effect.Effect<TrustGrantUsageResult, never>;

  /** Optional helper to clear all grants in an in-memory store (test isolation). */
  readonly clear?: () => Effect.Effect<void, TrustGrantError>;
}

/** Effect Context.Tag for the TrustGrantStore service. */
export class TrustGrantStore extends Context.Tag("TrustGrantStore")<
  TrustGrantStore,
  TrustGrantStoreService
>() {}

interface StoreState {
  readonly grants: ReadonlyMap<TrustGrantId, TrustGrant>;
  readonly dedupIndex: ReadonlyMap<string, TrustGrantId>;
}

const dedupKeyOf = (
  scope: string,
  scopeOwnerId: string,
  workspaceRoot: string | undefined,
  canonicalTarget: string,
): string => `${scope}\0${scopeOwnerId}\0${workspaceRoot ?? ""}\0${canonicalTarget}`;

const normalizeCost = (value: number): number =>
  value === 0 ? 0 : Number(value.toPrecision(12));

const isGrantExpiredOrExhausted = (grant: TrustGrant, now: number): boolean => {
  if (grant.expiresAt !== undefined && grant.expiresAt <= now) return true;
  if (grant.maxCalls !== undefined && grant.callsUsed >= grant.maxCalls) return true;
  if (grant.maxCost !== undefined && grant.costUsed >= grant.maxCost) return true;
  return false;
};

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

const buildInitialState = (initial?: readonly TrustGrant[]): StoreState => {
  const grants = new Map<TrustGrantId, TrustGrant>();
  const dedupIndex = new Map<string, TrustGrantId>();
  if (initial) {
    for (const grant of initial) {
      const ws =
        grant.workspaceRoot !== undefined && grant.workspaceRoot.length > 0
          ? canonicalizeWorkspaceRoot(grant.workspaceRoot)
          : undefined;
      grants.set(grant.id, grant);
      dedupIndex.set(
        dedupKeyOf(grant.scope, grant.scopeOwnerId, ws, grant.target),
        grant.id,
      );
    }
  }
  return { grants, dedupIndex };
};

/**
 * Create an in-memory Ref-backed {@link TrustGrantStoreService}.
 *
 * @param initial — Optional seed grants pre-populated into the store.
 */
export const makeTrustGrantStore = (
  initial?: readonly TrustGrant[],
): Effect.Effect<TrustGrantStoreService, never> =>
  Effect.gen(function* () {
    const stateRef = yield* Ref.make<StoreState>(buildInitialState(initial));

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
        const key = dedupKeyOf(
          input.scope,
          input.scopeOwnerId,
          canonicalWorkspaceRoot,
          canonicalTarget,
        );

        return yield* Ref.modify(stateRef, (state) => {
          const existingId = state.dedupIndex.get(key);
          const existing = existingId !== undefined ? state.grants.get(existingId) : undefined;

          let nextGrant: TrustGrant;
          if (existing !== undefined) {
            const wasRevoked = existing.revokedAt !== undefined;
            const wasExpiredByTtl =
              existing.expiresAt !== undefined && existing.expiresAt <= now;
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
            const nextReason = input.reason !== undefined ? input.reason : reviving ? undefined : existing.reason;

            nextGrant = {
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
              callsUsed: reviving ? 0 : existing.callsUsed,
              costUsed: reviving ? 0 : existing.costUsed,
              ...(nextReason !== undefined ? { reason: nextReason } : {}),
            };
          } else {
            const id = input.id ?? generateTrustGrantId();
            nextGrant = {
              id,
              scope: input.scope,
              scopeOwnerId: input.scopeOwnerId,
              ...(canonicalWorkspaceRoot !== undefined
                ? { workspaceRoot: canonicalWorkspaceRoot }
                : {}),
              target: canonicalTarget,
              ...(input.effectCeiling !== undefined ? { effectCeiling: input.effectCeiling } : {}),
              ...(input.annotationsHash !== undefined
                ? { annotationsHash: input.annotationsHash }
                : {}),
              ...(input.mcpTrustMode !== undefined ? { mcpTrustMode: input.mcpTrustMode } : {}),
              createdAt: now,
              ...(effectiveExpiresAt !== undefined ? { expiresAt: effectiveExpiresAt } : {}),
              ...(input.maxCalls !== undefined ? { maxCalls: input.maxCalls } : {}),
              ...(input.maxCost !== undefined ? { maxCost: input.maxCost } : {}),
              callsUsed: 0,
              costUsed: 0,
              ...(input.reason !== undefined ? { reason: input.reason } : {}),
            };
          }

          const nextGrants = new Map(state.grants);
          nextGrants.set(nextGrant.id, nextGrant);
          const nextDedup = new Map(state.dedupIndex);
          nextDedup.set(key, nextGrant.id);
          return [nextGrant, { grants: nextGrants, dedupIndex: nextDedup }] as const;
        });
      });

    const list: TrustGrantStoreService["list"] = (filter) =>
      Effect.map(Ref.get(stateRef), (state) => {
        const now = filter?.now ?? Date.now();
        const includeExpired = filter?.includeExpired ?? false;
        const includeRevoked = filter?.includeRevoked ?? false;
        const canonicalFilterWs =
          filter?.workspaceRoot !== undefined && filter.workspaceRoot.trim().length > 0
            ? canonicalizeWorkspaceRoot(filter.workspaceRoot)
            : undefined;

        const out: TrustGrant[] = [];
        for (const grant of state.grants.values()) {
          if (filter?.scope !== undefined && grant.scope !== filter.scope) continue;
          if (
            filter?.scopeOwnerId !== undefined &&
            grant.scopeOwnerId !== filter.scopeOwnerId
          ) {
            continue;
          }
          if (canonicalFilterWs !== undefined && grant.workspaceRoot !== canonicalFilterWs) {
            continue;
          }
          if (filter?.target !== undefined && grant.target !== filter.target) continue;
          if (!includeRevoked && grant.revokedAt !== undefined) continue;
          if (!includeExpired && isGrantExpiredOrExhausted(grant, now)) continue;
          out.push(grant);
        }
        return out;
      });

    const get: TrustGrantStoreService["get"] = (id) =>
      Effect.map(Ref.get(stateRef), (state) => Option.fromNullable(state.grants.get(id)));

    const revoke: TrustGrantStoreService["revoke"] = (id, reason, nowArg) => {
      const now = nowArg ?? Date.now();
      return Ref.modify(stateRef, (state) => {
        const existing = state.grants.get(id);
        if (existing === undefined || existing.revokedAt !== undefined) {
          return [false, state] as const;
        }
        const updated: TrustGrant = {
          ...existing,
          revokedAt: now,
          updatedAt: now,
          ...(reason !== undefined ? { reason } : {}),
        };
        const nextGrants = new Map(state.grants);
        nextGrants.set(id, updated);
        return [true, { grants: nextGrants, dedupIndex: state.dedupIndex }] as const;
      });
    };

    const recordUsage: TrustGrantStoreService["recordUsage"] = (
      id,
      costDeltaArg,
      nowArg,
    ) => {
      const now = nowArg ?? Date.now();
      const delta =
        costDeltaArg !== undefined && Number.isFinite(costDeltaArg) && costDeltaArg > 0
          ? costDeltaArg
          : 0;

      return Ref.modify(stateRef, (state): readonly [TrustGrantUsageResult, StoreState] => {
        const existing = state.grants.get(id);
        if (existing === undefined) {
          return [{ ok: false, reason: "not-found" }, state];
        }
        if (existing.revokedAt !== undefined) {
          return [{ ok: false, reason: "revoked", grant: existing }, state];
        }
        if (existing.expiresAt !== undefined && existing.expiresAt <= now) {
          return [{ ok: false, reason: "ttl", grant: existing }, state];
        }
        if (existing.maxCalls !== undefined && existing.callsUsed >= existing.maxCalls) {
          return [{ ok: false, reason: "max-calls", grant: existing }, state];
        }
        const nextCost = normalizeCost(existing.costUsed + delta);
        if (
          existing.maxCost !== undefined &&
          (existing.costUsed >= existing.maxCost || (delta > 0 && nextCost > existing.maxCost))
        ) {
          return [{ ok: false, reason: "max-cost", grant: existing }, state];
        }

        const updated: TrustGrant = {
          ...existing,
          callsUsed: existing.callsUsed + 1,
          costUsed: nextCost,
          updatedAt: now,
        };
        const nextGrants = new Map(state.grants);
        nextGrants.set(id, updated);
        return [
          { ok: true, grant: updated },
          { grants: nextGrants, dedupIndex: state.dedupIndex },
        ];
      });
    };

    const clear: NonNullable<TrustGrantStoreService["clear"]> = () =>
      Ref.set(stateRef, { grants: new Map(), dedupIndex: new Map() });

    return {
      upsert,
      list,
      get,
      revoke,
      recordUsage,
      clear,
    };
  });

/**
 * Create a fresh {@link TrustGrantStore} Layer optionally seeded with `initial` grants.
 */
export const makeTrustGrantStoreLayer = (
  initial?: readonly TrustGrant[],
): Layer.Layer<TrustGrantStore> =>
  Layer.effect(TrustGrantStore, makeTrustGrantStore(initial));

/** Default in-memory {@link TrustGrantStore} Layer. */
export const TrustGrantStoreLive: Layer.Layer<TrustGrantStore> = makeTrustGrantStoreLayer();

/**
 * Create a monotonic, read-only narrowed view over `parent` (`child <= parent`).
 *
 * - `list` and `get` expose strictly grants satisfying `predicate(grant) === true`.
 * - `recordUsage` delegates to `parent` only when the grant exists and passes `predicate`;
 *   otherwise returns `{ ok: false, reason: "not-found" }` without mutating `parent`.
 * - `upsert`, `revoke`, and `clear` always fail with
 *   `TrustGrantError({ code: "narrowed-readonly" })` so a delegated child agent can
 *   never widen or mutate parent grants.
 */
export const makeNarrowedTrustGrantStore = (
  parent: TrustGrantStoreService,
  predicate: (grant: TrustGrant) => boolean,
): TrustGrantStoreService => ({
  upsert: (input) =>
    Effect.fail(
      new TrustGrantError({
        code: "narrowed-readonly",
        message: "Cannot upsert grants on a narrowed read-only TrustGrantStore view",
        target: input.target,
      }),
    ),

  list: (filter) =>
    Effect.map(parent.list(filter), (grants) => grants.filter(predicate)),

  get: (id) =>
    Effect.map(parent.get(id), (maybe) => Option.filter(maybe, predicate)),

  revoke: () =>
    Effect.fail(
      new TrustGrantError({
        code: "narrowed-readonly",
        message: "Cannot revoke grants on a narrowed read-only TrustGrantStore view",
      }),
    ),

  recordUsage: (id, costDelta, now) =>
    Effect.flatMap(parent.get(id), (maybe) => {
      if (Option.isNone(maybe) || !predicate(maybe.value)) {
        return Effect.succeed<TrustGrantUsageResult>({
          ok: false,
          reason: "not-found",
        });
      }
      return parent.recordUsage(id, costDelta, now);
    }),

  clear: () =>
    Effect.fail(
      new TrustGrantError({
        code: "narrowed-readonly",
        message: "Cannot clear grants on a narrowed read-only TrustGrantStore view",
      }),
    ),
});

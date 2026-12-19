/**
 * Tool result cache — in-memory LRU-like cache for deterministic tool outputs.
 *
 * Caches results keyed by `toolName + args hash`. Which tools are cached, and
 * which calls clear the cache, is decided from tool definition metadata at the
 * `ToolService.execute` boundary ({@link isResultCacheable},
 * {@link invalidatesCachedResults}), never from the tool's name. The name list
 * below is only a backstop for direct callers of `check`/`store`.
 * TTL-based expiration with configurable defaults.
 */
import { Effect, Ref, Context, Layer } from "effect";
import type { ToolDefinition } from "../types.js";

// ── Eligibility (decided from metadata) ──────────────────────────────────────

/**
 * True only when a tool opted in with `isCacheable: true`. Omitted metadata
 * means NOT cached: a cached run of a tool whose output depends on state
 * (files, processes, run-internal stores) is a stale result the model reads
 * as truth, e.g. a test re-run returning the old failing output.
 */
export const isResultCacheable = (def: Pick<ToolDefinition, "isCacheable">): boolean =>
  def.isCacheable === true;

/**
 * True when a call of this tool can change state that cached results read
 * (files, processes, remote state), so every cached result must be dropped
 * after it runs. Fails closed: only a tool that declares
 * `mutatesExternalState: false` leaves the cache alone. The whole cache is
 * cleared, not per-path entries: which cached read a write affects (a file
 * read, a directory listing, a grep over that file) is not knowable from the
 * arguments in general.
 */
export const invalidatesCachedResults = (def: Pick<ToolDefinition, "mutatesExternalState">): boolean =>
  def.mutatesExternalState !== false;

// ── Types ────────────────────────────────────────────────────────────────────

/** Configuration for tool result caching. */
export interface ToolResultCacheConfig {
  /** Default TTL in milliseconds (default: 300_000 = 5 minutes) */
  readonly defaultTtlMs?: number;
  /** Maximum number of cached entries before eviction (default: 500) */
  readonly maxEntries?: number;
  /** Tool names that must never be cached (side-effecting tools) */
  readonly uncacheableTools?: readonly string[];
}

interface CacheEntry {
  readonly toolName: string;
  readonly argsKey: string;
  readonly result: unknown;
  readonly success: boolean;
  readonly createdAt: number;
  readonly ttlMs: number;
  hitCount: number;
}

/** Cache statistics for observability. */
export interface ToolCacheStats {
  readonly entries: number;
  readonly totalHits: number;
  readonly totalMisses: number;
}

// ── Default uncacheable tools (side-effecting) ───────────────────────────────

const DEFAULT_UNCACHEABLE = new Set([
  "file-write",
  "write-file",
  "fs-write",
  "writefile",
  "file-edit",
  "code-execute",
  "recall",
  "send-email",
  "send-message",
]);

// ── Cache key generation ─────────────────────────────────────────────────────

/**
 * Copy of `value` with object keys sorted at every depth, so serialization is
 * deterministic and keeps nested fields. (An array of top-level key names as
 * the `JSON.stringify` replacer drops every nested key not in that list, so
 * calls differing only in a nested field shared one key.)
 */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value === null || typeof value !== "object") return value;
  // Non-plain objects (Date, class instances) keep their own JSON form.
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) sorted[key] = sortKeysDeep(record[key]);
  return sorted;
}

function makeCacheKey(toolName: string, rawArgs: Record<string, unknown>, scope?: string): string {
  // The cache is a public service: a direct caller may pass undefined args
  // for a zero-argument call. Key it the same as `{}`.
  const args = rawArgs ?? {};
  const base = `${toolName}::${JSON.stringify(sortKeysDeep(args))}`;
  return scope === undefined ? base : `${base}::${scope}`;
}

// ── Service Tag ──────────────────────────────────────────────────────────────

/**
 * Tool result cache service. Check before executing, store after.
 */
export class ToolResultCache extends Context.Tag("ToolResultCache")<
  ToolResultCache,
  {
    /**
     * Check cache for a tool result. Returns the cached result or null.
     * `scope` separates entries that share tool and arguments but not
     * context; `ToolService` passes the run's file root, so a relative path
     * never returns another workspace's file.
     */
    readonly check: (
      toolName: string,
      args: Record<string, unknown>,
      scope?: string,
    ) => Effect.Effect<{ result: unknown; success: boolean } | null>;
    /** Store a tool result in the cache (same `scope` as {@link check}). */
    readonly store: (
      toolName: string,
      args: Record<string, unknown>,
      result: unknown,
      success: boolean,
      ttlMs?: number,
      scope?: string,
    ) => Effect.Effect<void>;
    /** Invalidate a specific tool/args(/scope) combo, or all entries for a tool. */
    readonly invalidate: (
      toolName: string,
      args?: Record<string, unknown>,
      scope?: string,
    ) => Effect.Effect<void>;
    /** Drop every cached entry (after a call that can change what reads see). */
    readonly clear: () => Effect.Effect<void>;
    /** Get cache statistics. */
    readonly getStats: () => Effect.Effect<ToolCacheStats>;
  }
>() {}

// ── Live implementation ──────────────────────────────────────────────────────

/**
 * Create a ToolResultCache layer backed by an in-memory Ref.
 */
export const ToolResultCacheLive = (config?: ToolResultCacheConfig) =>
  Layer.effect(
    ToolResultCache,
    Effect.gen(function* () {
      const defaultTtl = config?.defaultTtlMs ?? 300_000;
      const maxEntries = config?.maxEntries ?? 500;
      const uncacheable = new Set([
        ...DEFAULT_UNCACHEABLE,
        ...(config?.uncacheableTools ?? []),
      ]);

      const cacheRef = yield* Ref.make<Map<string, CacheEntry>>(new Map());
      const statsRef = yield* Ref.make({ totalHits: 0, totalMisses: 0 });

      const evictExpired = (cache: Map<string, CacheEntry>) => {
        const now = Date.now();
        for (const [key, entry] of cache) {
          if (now - entry.createdAt > entry.ttlMs) {
            cache.delete(key);
          }
        }
      };

      return ToolResultCache.of({
        check: (toolName, args, scope) =>
          Effect.gen(function* () {
            if (uncacheable.has(toolName)) return null;

            const key = makeCacheKey(toolName, args, scope);
            const cache = yield* Ref.get(cacheRef);
            const entry = cache.get(key);

            if (!entry) {
              yield* Ref.update(statsRef, (s) => ({
                ...s,
                totalMisses: s.totalMisses + 1,
              }));
              return null;
            }

            // Check TTL
            if (Date.now() - entry.createdAt > entry.ttlMs) {
              cache.delete(key);
              yield* Ref.update(statsRef, (s) => ({
                ...s,
                totalMisses: s.totalMisses + 1,
              }));
              return null;
            }

            entry.hitCount++;
            yield* Ref.update(statsRef, (s) => ({
              ...s,
              totalHits: s.totalHits + 1,
            }));
            return { result: entry.result, success: entry.success };
          }),

        store: (toolName, args, result, success, ttlMs, scope) =>
          Effect.gen(function* () {
            if (uncacheable.has(toolName)) return;

            const key = makeCacheKey(toolName, args, scope);
            yield* Ref.update(cacheRef, (cache) => {
              evictExpired(cache);

              // Evict the oldest entry if at capacity. Re-storing a key that is
              // already cached replaces it in place, so nothing else goes.
              if (!cache.has(key) && cache.size >= maxEntries) {
                let oldestKey: string | null = null;
                let oldestTime = Infinity;
                for (const [k, v] of cache) {
                  if (v.createdAt < oldestTime) {
                    oldestTime = v.createdAt;
                    oldestKey = k;
                  }
                }
                if (oldestKey) cache.delete(oldestKey);
              }

              cache.set(key, {
                toolName,
                argsKey: key,
                result,
                success,
                createdAt: Date.now(),
                ttlMs: ttlMs ?? defaultTtl,
                hitCount: 0,
              });
              return cache;
            });
          }),

        invalidate: (toolName, args, scope) =>
          Ref.update(cacheRef, (cache) => {
            if (args) {
              cache.delete(makeCacheKey(toolName, args, scope));
            } else {
              // Invalidate all entries for this tool
              for (const [key, entry] of cache) {
                if (entry.toolName === toolName) cache.delete(key);
              }
            }
            return cache;
          }),

        clear: () =>
          Ref.update(cacheRef, (cache) => {
            cache.clear();
            return cache;
          }),

        getStats: () =>
          Effect.gen(function* () {
            const cache = yield* Ref.get(cacheRef);
            const stats = yield* Ref.get(statsRef);
            return {
              entries: cache.size,
              totalHits: stats.totalHits,
              totalMisses: stats.totalMisses,
            };
          }),
      });
    }),
  );

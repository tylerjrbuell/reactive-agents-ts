/**
 * Local JSON-backed `TrustGrantStoreService` for `rax trust` and `rax policy check`.
 *
 * Wraps `@reactive-agents/core`'s `makeTrustGrantStore` so validation,
 * canonicalization, upsert deduplication, and atomic usage counters come from
 * the single core implementation with zero parallel logic.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import {
  makeTrustGrantStore,
  type TrustGrant,
  type TrustGrantStoreService,
} from "@reactive-agents/core";

/** Environment variable overriding the default local trust grant store file path. */
export const RAX_TRUST_FILE_ENV = "RAX_TRUST_FILE";

/** Resolve the local trust store file path (`--store` -> `RAX_TRUST_FILE` -> `~/.reactive-agents/trust-grants.json`). */
export function resolveTrustStorePath(
  storeFlag?: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string {
  const fromFlag = storeFlag?.trim();
  if (fromFlag) return resolve(fromFlag);
  const fromEnv = env[RAX_TRUST_FILE_ENV]?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(homeDir, ".reactive-agents", "trust-grants.json");
}

/** Load persisted TrustGrants from a local JSON file; returns `[]` when absent. */
export function loadLocalTrustGrants(filePath: string): readonly TrustGrant[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8").trim();
  if (raw.length === 0) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid trust store file "${filePath}": expected a JSON array.`);
  }
  return parsed as readonly TrustGrant[];
}

/** Persist TrustGrants to a local JSON file with owner-only permissions (`0700` dir, `0600` file). */
export function saveLocalTrustGrants(
  filePath: string,
  grants: readonly TrustGrant[],
): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(filePath, `${JSON.stringify(grants, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

/**
 * Create a file-backed {@link TrustGrantStoreService} delegating all logic to
 * `@reactive-agents/core`'s `makeTrustGrantStore` and flushing on every mutation.
 */
export function createFileBackedTrustGrantStore(
  filePath: string,
): Effect.Effect<TrustGrantStoreService, never> {
  return Effect.gen(function* () {
    const initial = loadLocalTrustGrants(filePath);
    const inner = yield* makeTrustGrantStore(initial);

    const flush = (): Effect.Effect<void, never> =>
      Effect.gen(function* () {
        const all = yield* inner.list({
          includeExpired: true,
          includeRevoked: true,
        });
        saveLocalTrustGrants(filePath, all);
      });

    return {
      upsert: (input, now) =>
        Effect.gen(function* () {
          const grant = yield* inner.upsert(input, now);
          yield* flush();
          return grant;
        }),
      list: (filter) => inner.list(filter),
      get: (id) => inner.get(id),
      revoke: (id, reason, now) =>
        Effect.gen(function* () {
          const changed = yield* inner.revoke(id, reason, now);
          if (changed) yield* flush();
          return changed;
        }),
      recordUsage: (id, costDelta, now) =>
        Effect.gen(function* () {
          const res = yield* inner.recordUsage(id, costDelta, now);
          if (res.ok) yield* flush();
          return res;
        }),
      clear: () =>
        Effect.gen(function* () {
          if (inner.clear) yield* inner.clear();
          yield* flush();
        }),
    };
  });
}

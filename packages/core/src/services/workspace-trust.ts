import { Effect, Option } from "effect";
import {
  canonicalizeWorkspaceRoot,
  type TrustGrant,
  type TrustGrantId,
} from "../types/trust-grant.js";
import {
  TrustGrantError,
  type TrustGrantStoreService,
} from "./trust-grant-store.js";

/**
 * Unified one-time Workspace Trust primitives built directly on top of
 * {@link TrustGrantStore} (`workspaceRoot` scoping, Item 355).
 *
 * Browser-safe: avoids static `node:*` imports so `@reactive-agents/core` can
 * be bundled by Cortex UI while resolving `os.homedir()` via
 * `process.getBuiltinModule` on Bun and Node 22.5+.
 *
 * @module
 */

/** Canonical {@link TrustTarget} identifying a workspace trust grant in {@link TrustGrantStore}. */
export const WORKSPACE_TRUST_TARGET = "tool:workspace-trust" as const;

/** Calm safety explanation shown when a workspace resolves to the user's home directory. */
export const HOME_FOLDER_TRUST_NOTICE =
  "This is your home folder, so Yes lasts for this session only." as const;

/** Default `scopeOwnerId` used for persistent workspace-level trust grants. */
export const WORKSPACE_TRUST_OWNER = "workspace" as const;

/** Persistence mode of a workspace's trust state. */
export type WorkspaceTrustPersistence = "persistent" | "session-only" | "untrusted";

/** Resolved trust status for a candidate workspace root. */
export interface WorkspaceTrustStatus {
  /** Canonicalized (symlink-resolved) workspace path. */
  readonly canonicalPath: string;
  /** True when `canonicalPath` resolves to the user's home directory (`os.homedir()`). */
  readonly isHomeDirectory: boolean;
  /** True when an active matching workspace trust grant authorizes this workspace. */
  readonly trusted: boolean;
  /** Whether trust is persisted across sessions, scoped to this session only, or absent. */
  readonly persistence: WorkspaceTrustPersistence;
  /** The active matching grant, when trusted. */
  readonly grant?: TrustGrant;
  /** Safety notice shown to the user (always set when `isHomeDirectory` is true). */
  readonly notice?: string;
}

/** Options for {@link checkWorkspaceTrust}. */
export interface CheckWorkspaceTrustOptions {
  /** Current session identifier used to match session-only grants (required to trust `$HOME`). */
  readonly sessionId?: string;
  /** Override for `os.homedir()` (primarily for deterministic testing). */
  readonly homeDir?: string;
  /** Reference epoch timestamp in milliseconds for TTL checks. Defaults to `Date.now()`. */
  readonly now?: number;
}

/** Options for {@link grantWorkspaceTrust}. */
export interface GrantWorkspaceTrustOptions {
  /** Current session identifier for session-only grants (including `$HOME`). */
  readonly sessionId?: string;
  /** Force session-only trust even for non-home workspaces. */
  readonly sessionOnly?: boolean;
  /** Override for `os.homedir()` (primarily for deterministic testing). */
  readonly homeDir?: string;
  /** Optional human-readable rationale stored on the grant. */
  readonly reason?: string;
  /** Optional relative TTL in milliseconds. */
  readonly ttlMs?: number;
  /** Reference epoch timestamp in milliseconds. Defaults to `Date.now()`. */
  readonly now?: number;
}

/** Result of {@link grantWorkspaceTrust}. */
export interface GrantWorkspaceTrustResult {
  /** Created or updated TrustGrant stored in {@link TrustGrantStore}. */
  readonly grant: TrustGrant;
  /** Resulting trust status for the workspace. */
  readonly status: WorkspaceTrustStatus;
}

/** Options for {@link listTrustedWorkspaces}. */
export interface ListTrustedWorkspacesOptions {
  /** Include expired grants. Defaults to `false`. */
  readonly includeExpired?: boolean;
  /** Include revoked grants. Defaults to `false`. */
  readonly includeRevoked?: boolean;
  /** Reference epoch timestamp in milliseconds. Defaults to `Date.now()`. */
  readonly now?: number;
}

/** Result of {@link revokeWorkspaceTrust}. */
export interface RevokeWorkspaceTrustResult {
  /** Grant IDs transitioned from active to revoked. */
  readonly revokedIds: readonly TrustGrantId[];
  /** True when at least one active grant was revoked. */
  readonly revoked: boolean;
}

interface NodeOsLike {
  homedir(): string;
}

const getBuiltinOs = (): NodeOsLike | undefined => {
  const proc = (
    globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }
  ).process;
  if (typeof proc?.getBuiltinModule === "function") {
    try {
      return proc.getBuiltinModule("node:os") as NodeOsLike | undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
};

/**
 * Resolve and canonicalize the user's home directory via `realpathSync`.
 * Returns `""` in browser environments unless `overrideHomeDir` is provided.
 */
export function resolveHomeDirectory(overrideHomeDir?: string): string {
  const raw = overrideHomeDir ?? getBuiltinOs()?.homedir() ?? "";
  if (raw.trim().length === 0) return "";
  return canonicalizeWorkspaceRoot(raw);
}

/**
 * Determine whether `workspacePath` resolves (symlink-safely) to the user's
 * home directory (`os.homedir()`).
 */
export function isHomeDirectoryPath(
  workspacePath: string,
  overrideHomeDir?: string,
): boolean {
  const canonicalWorkspace = canonicalizeWorkspaceRoot(workspacePath);
  const canonicalHome = resolveHomeDirectory(overrideHomeDir);
  if (canonicalWorkspace.length === 0 || canonicalHome.length === 0) return false;
  return canonicalWorkspace === canonicalHome;
}

/** Type guard identifying a {@link TrustGrant} that represents workspace trust. */
export function isWorkspaceTrustGrant(grant: Pick<TrustGrant, "target">): boolean {
  return grant.target === WORKSPACE_TRUST_TARGET;
}

/**
 * Check whether `workspacePath` is currently trusted in `store`.
 *
 * Home-folder safety guard: when `workspacePath` resolves to `$HOME`, only an
 * active `session`-scoped grant matching `opts.sessionId` is accepted — any
 * persistent `workspace`-scoped grant on `$HOME` is intentionally ignored so
 * the home directory can never remain trusted permanently across sessions.
 */
export function checkWorkspaceTrust(
  store: TrustGrantStoreService,
  workspacePath: string,
  opts: CheckWorkspaceTrustOptions = {},
): Effect.Effect<WorkspaceTrustStatus, never> {
  return Effect.gen(function* () {
    const canonicalPath = canonicalizeWorkspaceRoot(workspacePath);
    const isHomeDirectory =
      canonicalPath.length > 0 && isHomeDirectoryPath(canonicalPath, opts.homeDir);

    if (canonicalPath.length === 0) {
      return {
        canonicalPath: "",
        isHomeDirectory: false,
        trusted: false,
        persistence: "untrusted" as const,
      };
    }

    const candidates = yield* store.list({
      target: WORKSPACE_TRUST_TARGET,
      workspaceRoot: canonicalPath,
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    });

    const sessionId = opts.sessionId?.trim();
    const sessionMatch =
      sessionId && sessionId.length > 0
        ? candidates.find(
            (g) => g.scope === "session" && g.scopeOwnerId === sessionId,
          )
        : undefined;

    if (isHomeDirectory) {
      return {
        canonicalPath,
        isHomeDirectory: true,
        trusted: sessionMatch !== undefined,
        persistence: sessionMatch !== undefined ? ("session-only" as const) : ("untrusted" as const),
        ...(sessionMatch !== undefined ? { grant: sessionMatch } : {}),
        notice: HOME_FOLDER_TRUST_NOTICE,
      };
    }

    const persistentMatch = candidates.find((g) => g.scope === "workspace");
    const matched = persistentMatch ?? sessionMatch;

    return {
      canonicalPath,
      isHomeDirectory: false,
      trusted: matched !== undefined,
      persistence:
        matched === undefined
          ? ("untrusted" as const)
          : matched.scope === "workspace"
            ? ("persistent" as const)
            : ("session-only" as const),
      ...(matched !== undefined ? { grant: matched } : {}),
    };
  });
}

/**
 * Grant trust for `workspacePath` inside `store`.
 *
 * Canonicalizes `workspacePath` via `realpathSync` (symlink-safe). When the
 * resolved path is the user's home directory (`os.homedir()`) or
 * `opts.sessionOnly` is true, trust is automatically scoped to `"session"`
 * (never `"workspace"`), guaranteeing `$HOME` is never persisted forever.
 */
export function grantWorkspaceTrust(
  store: TrustGrantStoreService,
  workspacePath: string,
  opts: GrantWorkspaceTrustOptions = {},
): Effect.Effect<GrantWorkspaceTrustResult, TrustGrantError> {
  return Effect.gen(function* () {
    const canonicalPath = canonicalizeWorkspaceRoot(workspacePath);
    if (canonicalPath.length === 0) {
      return yield* Effect.fail(
        new TrustGrantError({
          code: "invalid-workspace",
          message: `Invalid workspace path "${workspacePath}"`,
          target: WORKSPACE_TRUST_TARGET,
        }),
      );
    }

    const isHomeDirectory = isHomeDirectoryPath(canonicalPath, opts.homeDir);
    const sessionOnly = isHomeDirectory || opts.sessionOnly === true;
    const scope = sessionOnly ? ("session" as const) : ("workspace" as const);
    const scopeOwnerId = sessionOnly
      ? (opts.sessionId?.trim() || "session")
      : WORKSPACE_TRUST_OWNER;
    const reason =
      opts.reason ??
      (isHomeDirectory
        ? HOME_FOLDER_TRUST_NOTICE
        : sessionOnly
          ? "Trusted workspace for this session"
          : "Trusted workspace");

    const grant = yield* store.upsert(
      {
        scope,
        scopeOwnerId,
        workspaceRoot: canonicalPath,
        target: WORKSPACE_TRUST_TARGET,
        ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
        reason,
      },
      opts.now,
    );

    const status: WorkspaceTrustStatus = {
      canonicalPath,
      isHomeDirectory,
      trusted: true,
      persistence: sessionOnly ? "session-only" : "persistent",
      grant,
      ...(isHomeDirectory ? { notice: HOME_FOLDER_TRUST_NOTICE } : {}),
    };

    return { grant, status };
  });
}

/**
 * List workspace trust grants stored in `store`.
 */
export function listTrustedWorkspaces(
  store: TrustGrantStoreService,
  opts: ListTrustedWorkspacesOptions = {},
): Effect.Effect<readonly TrustGrant[], never> {
  return store.list({
    target: WORKSPACE_TRUST_TARGET,
    ...(opts.includeExpired !== undefined ? { includeExpired: opts.includeExpired } : {}),
    ...(opts.includeRevoked !== undefined ? { includeRevoked: opts.includeRevoked } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
}

/**
 * Revoke workspace trust by either a {@link TrustGrantId} or a workspace path
 * (canonicalized via `realpathSync`).
 */
export function revokeWorkspaceTrust(
  store: TrustGrantStoreService,
  pathOrId: string,
  opts: { readonly reason?: string; readonly now?: number } = {},
): Effect.Effect<RevokeWorkspaceTrustResult, TrustGrantError> {
  return Effect.gen(function* () {
    const trimmed = pathOrId.trim();
    if (trimmed.length === 0) {
      return { revokedIds: [], revoked: false };
    }

    const byId = yield* store.get(trimmed as TrustGrantId);
    if (Option.isSome(byId) && isWorkspaceTrustGrant(byId.value)) {
      const changed = yield* store.revoke(byId.value.id, opts.reason, opts.now);
      return {
        revokedIds: changed ? [byId.value.id] : [],
        revoked: changed,
      };
    }

    const canonicalPath = canonicalizeWorkspaceRoot(trimmed);
    if (canonicalPath.length === 0) {
      return { revokedIds: [], revoked: false };
    }

    const matches = yield* store.list({
      target: WORKSPACE_TRUST_TARGET,
      workspaceRoot: canonicalPath,
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    });

    const revokedIds: TrustGrantId[] = [];
    for (const grant of matches) {
      const changed = yield* store.revoke(grant.id, opts.reason, opts.now);
      if (changed) revokedIds.push(grant.id);
    }

    return {
      revokedIds,
      revoked: revokedIds.length > 0,
    };
  });
}

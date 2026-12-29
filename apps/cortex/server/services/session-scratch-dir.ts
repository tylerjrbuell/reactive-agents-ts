/**
 * Per-session scratch workspace root for unattached Cortex chat sessions and desk runs.
 *
 * When a session or desk run specifies neither an explicit `workspace` nor a
 * `terminalShellOptions.cwd`, Cortex routes `file-*`, `code-execute`, and `shell-execute`
 * to a single isolated directory at `<scratchBaseDir>/<safeId>` (mode `0o700`),
 * where `<scratchBaseDir>` defaults to `path.join(realpathSync(os.tmpdir()), "rax-scratch")`
 * (overridable via `RAX_SCRATCH_DIR`, `CORTEX_SCRATCH_DIR`, or an explicit `scratchBaseDir` option).
 *
 * This path is injected at agent-build time only and MUST NOT be persisted into
 * `chat_sessions.agent_config` or run `launchParamsJson`, so the UI keeps reporting
 * that no explicit workspace is attached.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { cortexLog } from "../cortex-log.js";
import { cortexEnv } from "../env-config.js";
import type { BuildCortexAgentParams } from "./build-cortex-agent.js";
import { errorMessage } from "./private-path.js";

/** Default subdirectory name under the OS temp directory holding per-session scratch workspaces. */
export const RAX_SCRATCH_DIR_NAME = "rax-scratch";

/** Legacy subdirectory name constant (retained for compatibility checks). */
export const SCRATCH_DIR_NAME = "scratch";

/** Primary environment variable overriding the scratch base directory. */
export const RAX_SCRATCH_DIR_ENV = "RAX_SCRATCH_DIR";

/** Secondary environment variable overriding the scratch base directory. */
export const CORTEX_SCRATCH_DIR_ENV = "CORTEX_SCRATCH_DIR";

/** Default maximum age (7 days) before stale scratch directories are pruned at startup. */
export const DEFAULT_SCRATCH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const MAX_SCRATCH_ID_LENGTH = 200;

/** Result of validating/sanitizing a session or run ID for scratch directory naming. */
export type SanitizeScratchIdResult =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly reason: string };

/** Result of resolving or creating a per-session scratch directory. */
export type ScratchDirResult =
  | { readonly ok: true; readonly id: string; readonly dir: string }
  | { readonly ok: false; readonly reason: string };

/** Result of idempotently removing a per-session scratch directory. */
export type RemoveScratchDirResult =
  | { readonly ok: true; readonly removed: boolean }
  | { readonly ok: false; readonly reason: string };

/** Options for pruning stale per-session scratch directories. */
export interface PruneScratchDirsOptions {
  /** Minimum age in milliseconds before a scratch directory is eligible for pruning. Defaults to 7 days. */
  readonly maxAgeMs?: number;
  /** Reference timestamp in milliseconds (defaults to `Date.now()`). */
  readonly now?: number;
  /** Active session IDs (raw or sanitized) to preserve regardless of mtime. */
  readonly activeSessionIds?: ReadonlySet<string>;
}

/** Result of sweeping stale per-session scratch directories. */
export type PruneScratchDirsResult =
  | {
      readonly ok: true;
      readonly pruned: readonly string[];
      readonly skipped: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly pruned: readonly string[];
      readonly skipped: readonly string[];
    };

/**
 * Default base directory for per-session scratch workspaces:
 * `RAX_SCRATCH_DIR` -> `CORTEX_SCRATCH_DIR` -> `path.join(realpathSync(os.tmpdir()), "rax-scratch")`.
 */
export function defaultScratchBaseDir(env?: NodeJS.ProcessEnv): string {
  const source = env ?? cortexEnv().raw;
  const fromRax = source[RAX_SCRATCH_DIR_ENV]?.trim();
  if (fromRax) return resolve(fromRax);
  const fromCortex = source[CORTEX_SCRATCH_DIR_ENV]?.trim();
  if (fromCortex) return resolve(fromCortex);
  let tmpRoot: string;
  try {
    tmpRoot = realpathSync(tmpdir());
  } catch {
    tmpRoot = resolve(tmpdir());
  }
  return join(tmpRoot, RAX_SCRATCH_DIR_NAME);
}

/**
 * Resolve the scratch workspace base directory from an explicit override or `defaultScratchBaseDir`.
 */
export function resolveScratchBaseDir(
  explicitBaseDir?: string,
  env?: NodeJS.ProcessEnv,
): string {
  const trimmed = explicitBaseDir?.trim();
  if (trimmed) return resolve(trimmed);
  return defaultScratchBaseDir(env);
}

/**
 * Strictly validate and sanitize a session or run identifier into a single safe directory name.
 * Rejects empty/whitespace IDs, null bytes, path separators (`/` or `\`), dot segments,
 * and `..` traversal sequences.
 */
export function sanitizeScratchId(rawId: string): SanitizeScratchIdResult {
  if (typeof rawId !== "string" || rawId.trim().length === 0) {
    return { ok: false, reason: "Scratch session ID must be a non-empty string." };
  }
  if (rawId !== rawId.trim()) {
    return { ok: false, reason: "Scratch session ID must not have leading or trailing whitespace." };
  }
  if (rawId.includes("\0")) {
    return { ok: false, reason: "Scratch session ID must not contain null bytes." };
  }
  if (rawId.includes("/") || rawId.includes("\\")) {
    return { ok: false, reason: "Scratch session ID must not contain path separators." };
  }
  if (rawId === "." || rawId === ".." || rawId.includes("..")) {
    return { ok: false, reason: "Scratch session ID must not contain path traversal segments." };
  }
  const sanitized = rawId.replace(/[^A-Za-z0-9._-]/g, "_");
  if (!/[A-Za-z0-9]/.test(sanitized)) {
    return { ok: false, reason: "Scratch session ID must contain at least one alphanumeric character." };
  }
  if (sanitized.length > MAX_SCRATCH_ID_LENGTH) {
    return { ok: false, reason: `Scratch session ID exceeds maximum length of ${MAX_SCRATCH_ID_LENGTH} characters.` };
  }
  return { ok: true, id: sanitized };
}

/**
 * Resolve `<baseDir>/<safeId>` without touching disk, verifying that the
 * final path stays strictly nested as a direct child of `<baseDir>`.
 */
export function resolveSessionScratchDir(baseDir: string, sessionId: string): ScratchDirResult {
  if (typeof baseDir !== "string" || baseDir.trim().length === 0) {
    return { ok: false, reason: "Scratch base directory must be a non-empty path." };
  }
  const checked = sanitizeScratchId(sessionId);
  if (!checked.ok) return checked;

  const scratchRoot = resolve(baseDir);
  const target = resolve(scratchRoot, checked.id);
  const rel = relative(scratchRoot, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.includes(sep)) {
    return { ok: false, reason: `Resolved scratch path escapes ${scratchRoot}.` };
  }
  return { ok: true, id: checked.id, dir: target };
}

/**
 * Ensure `<baseDir>/<safeId>` exists with mode `0o700`.
 * Never throws; returns a tagged result on failure.
 */
export function ensureSessionScratchDir(baseDir: string, sessionId: string): ScratchDirResult {
  const resolved = resolveSessionScratchDir(baseDir, sessionId);
  if (!resolved.ok) return resolved;

  const scratchRoot = resolve(baseDir);
  try {
    mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
    mkdirSync(resolved.dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      chmodSync(scratchRoot, 0o700);
      chmodSync(resolved.dir, 0o700);
    }
    return resolved;
  } catch (err) {
    return { ok: false, reason: errorMessage(err) };
  }
}

/**
 * Safely and idempotently remove `<baseDir>/<safeId>`.
 * Returns `{ ok: true, removed: false }` if the directory does not exist. Never throws.
 */
export function removeSessionScratchDir(baseDir: string, sessionId: string): RemoveScratchDirResult {
  const resolved = resolveSessionScratchDir(baseDir, sessionId);
  if (!resolved.ok) return resolved;
  try {
    if (!existsSync(resolved.dir)) return { ok: true, removed: false };
    rmSync(resolved.dir, { recursive: true, force: true });
    return { ok: true, removed: true };
  } catch (err) {
    return { ok: false, reason: errorMessage(err) };
  }
}

/**
 * Non-fatally prune stale per-session scratch directories under `baseDir`.
 *
 * Uses `lstatSync` on both `baseDir` and each entry: never follows symlinks,
 * ignores non-directory entries, skips any entry matching `activeSessionIds`
 * (raw or sanitized), and deletes only real directories whose `mtimeMs` is at
 * least `maxAgeMs` old (default 7 days). Never throws.
 */
export function pruneStaleSessionScratchDirs(
  baseDir: string,
  opts?: PruneScratchDirsOptions,
): PruneScratchDirsResult {
  const pruned: string[] = [];
  const skipped: string[] = [];

  if (typeof baseDir !== "string" || baseDir.trim().length === 0) {
    return { ok: false, reason: "Scratch base directory must be a non-empty path.", pruned, skipped };
  }

  const scratchRoot = resolve(baseDir);
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_SCRATCH_MAX_AGE_MS;
  const now = opts?.now ?? Date.now();

  const activeNames = new Set<string>();
  if (opts?.activeSessionIds) {
    for (const rawId of opts.activeSessionIds) {
      activeNames.add(rawId);
      const checked = sanitizeScratchId(rawId);
      if (checked.ok) activeNames.add(checked.id);
    }
  }

  try {
    let rootStat;
    try {
      rootStat = lstatSync(scratchRoot);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === "ENOENT") return { ok: true, pruned, skipped };
      return { ok: false, reason: errorMessage(err), pruned, skipped };
    }

    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return {
        ok: false,
        reason: `Scratch base directory is not a real directory: ${scratchRoot}`,
        pruned,
        skipped,
      };
    }

    const entries = readdirSync(scratchRoot);
    for (const name of entries) {
      const entryPath = join(scratchRoot, name);
      const rel = relative(scratchRoot, resolve(entryPath));
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.includes(sep)) {
        skipped.push(name);
        continue;
      }

      let entryStat;
      try {
        entryStat = lstatSync(entryPath);
      } catch {
        skipped.push(name);
        continue;
      }

      if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
        skipped.push(name);
        continue;
      }

      if (activeNames.has(name)) {
        skipped.push(name);
        continue;
      }

      if (now - entryStat.mtimeMs >= maxAgeMs) {
        try {
          rmSync(entryPath, { recursive: true, force: true });
          pruned.push(name);
        } catch {
          skipped.push(name);
        }
      } else {
        skipped.push(name);
      }
    }

    return { ok: true, pruned, skipped };
  } catch (err) {
    return { ok: false, reason: errorMessage(err), pruned, skipped };
  }
}

/**
 * Non-fatal startup sweep of stale per-session scratch workspaces (>7d), skipping active sessions.
 * Logs a warning on failure or an info entry when directories are pruned; never throws.
 */
export function sweepStaleSessionScratchDirs(
  getActiveSessionIds: () => Iterable<string>,
  explicitBaseDir?: string,
): PruneScratchDirsResult {
  try {
    const activeSessionIds = new Set(getActiveSessionIds());
    const result = pruneStaleSessionScratchDirs(resolveScratchBaseDir(explicitBaseDir), { activeSessionIds });
    if (!result.ok) {
      cortexLog("warn", "storage", "stale scratch directory sweep failed", { reason: result.reason });
    } else if (result.pruned.length > 0) {
      cortexLog("info", "storage", "pruned stale session scratch directories", { count: result.pruned.length });
    }
    return result;
  } catch (err) {
    const reason = errorMessage(err);
    cortexLog("warn", "storage", "stale scratch directory sweep threw unexpectedly", { reason });
    return { ok: false, reason, pruned: [], skipped: [] };
  }
}

/**
 * A one-shot remover for a run's scratch directory, for the run's end (success, failure, a build that
 * never starts). `scratchDir` is what {@link withSessionScratchWorkspace} returned: set only when Cortex
 * made the directory itself, so with an explicit workspace or cwd the remover does nothing and a user's
 * directory is never touched. A failed removal is logged, never thrown.
 */
export function scratchRemover(baseDir: string, runId: string, scratchDir: string | undefined): () => void {
  return () => {
    if (scratchDir === undefined) return;
    const removed = removeSessionScratchDir(baseDir, runId);
    if (!removed.ok) cortexLog("warn", "runner", "could not remove the desk run's scratch directory", { runId, reason: removed.reason });
  };
}

/**
 * Deprecated alias for {@link resolveScratchBaseDir}.
 * Always resolves to the explicit override or `defaultScratchBaseDir()` (never `<cortexDataDir>/scratch`).
 */
export function resolveScratchDataDir(
  _db: { readonly filename?: string } | undefined,
  explicitBaseDir?: string,
): string {
  return resolveScratchBaseDir(explicitBaseDir);
}

/** True when the agent build params already carry an explicit `workspace` or `terminalShellOptions.cwd`. */
export function hasExplicitWorkspaceOrCwd(
  params: Pick<BuildCortexAgentParams, "workspace" | "terminalShellOptions">,
): boolean {
  const workspace = typeof params.workspace === "string" ? params.workspace.trim() : "";
  const cwd = typeof params.terminalShellOptions?.cwd === "string" ? params.terminalShellOptions.cwd.trim() : "";
  return workspace !== "" || cwd !== "";
}

/**
 * Resolve the effective workspace root for a chat session config:
 * explicit `workspace` -> explicit `terminalShellOptions.cwd` -> per-session scratch directory
 * (`resolveSessionScratchDir(resolveScratchBaseDir(opts?.scratchBaseDir, opts?.env), sessionId)`).
 *
 * Never mutates `agentConfig` and never creates directories on disk.
 */
export function resolveEffectiveSessionWorkspace(
  agentConfig: Readonly<Record<string, unknown>> | undefined,
  sessionId: string,
  opts?: { readonly scratchBaseDir?: string | undefined; readonly env?: NodeJS.ProcessEnv | undefined },
): string | undefined {
  const workspace = typeof agentConfig?.workspace === "string" ? agentConfig.workspace.trim() : "";
  if (workspace !== "") return workspace;
  const shellOpts = agentConfig?.terminalShellOptions as { cwd?: unknown } | undefined;
  const cwd = typeof shellOpts?.cwd === "string" ? shellOpts.cwd.trim() : "";
  if (cwd !== "") return cwd;
  const scratch = resolveSessionScratchDir(
    resolveScratchBaseDir(opts?.scratchBaseDir, opts?.env),
    sessionId,
  );
  return scratch.ok ? scratch.dir : undefined;
}

/** True when the build params enable any tool layer that could execute file, code, or shell operations. */
export function buildHasTools(params: BuildCortexAgentParams): boolean {
  return (
    params.tools !== undefined ||
    params.terminalTools === true ||
    (params.additionalToolNames?.length ?? 0) > 0 ||
    (params.extraTools?.length ?? 0) > 0 ||
    (params.agentTools?.length ?? 0) > 0 ||
    (params.mcpConfigs?.length ?? 0) > 0 ||
    params.metaTools?.enabled === true
  );
}

/**
 * Return `params` with `workspace` set to the session/run scratch directory ONLY when
 * tools are enabled and neither `workspace` nor `terminalShellOptions.cwd` is explicitly set.
 * Leaves `params` untouched otherwise (and never mutates the caller's object).
 */
export function withSessionScratchWorkspace(
  params: BuildCortexAgentParams,
  baseDir: string,
  sessionId: string,
): { readonly params: BuildCortexAgentParams; readonly scratchDir?: string } {
  if (!buildHasTools(params) || hasExplicitWorkspaceOrCwd(params)) {
    return { params };
  }
  const ensured = ensureSessionScratchDir(baseDir, sessionId);
  if (!ensured.ok) {
    return { params };
  }
  return {
    params: { ...params, workspace: ensured.dir },
    scratchDir: ensured.dir,
  };
}

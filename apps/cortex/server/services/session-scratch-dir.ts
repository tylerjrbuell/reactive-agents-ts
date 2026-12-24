/**
 * Per-session scratch workspace root for unattached Cortex chat sessions and desk runs.
 *
 * When a session or desk run specifies neither an explicit `workspace` nor a
 * `terminalShellOptions.cwd`, Cortex routes `file-*`, `code-execute`, and `shell-execute`
 * to a single isolated directory at `<cortexDataDir>/scratch/<safeId>` (mode `0o700`).
 *
 * This path is injected at agent-build time only and MUST NOT be persisted into
 * `chat_sessions.agent_config` or run `launchParamsJson`, so the UI keeps reporting
 * that no explicit workspace is attached.
 */
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { cortexLog } from "../cortex-log.js";
import type { BuildCortexAgentParams } from "./build-cortex-agent.js";
import { resolveCortexDataDir } from "./cortex-data-dir.js";
import { errorMessage } from "./private-path.js";

/** Subdirectory under `<cortexDataDir>` holding per-session scratch workspaces. */
export const SCRATCH_DIR_NAME = "scratch";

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
 * Resolve `<cortexDataDir>/scratch/<safeId>` without touching disk, verifying that the
 * final path stays strictly nested as a direct child of `<cortexDataDir>/scratch`.
 */
export function resolveSessionScratchDir(cortexDataDir: string, sessionId: string): ScratchDirResult {
  if (typeof cortexDataDir !== "string" || cortexDataDir.trim().length === 0) {
    return { ok: false, reason: "Cortex data directory must be a non-empty path." };
  }
  const checked = sanitizeScratchId(sessionId);
  if (!checked.ok) return checked;

  const scratchRoot = resolve(cortexDataDir, SCRATCH_DIR_NAME);
  const target = resolve(scratchRoot, checked.id);
  const rel = relative(scratchRoot, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.includes(sep)) {
    return { ok: false, reason: `Resolved scratch path escapes ${scratchRoot}.` };
  }
  return { ok: true, id: checked.id, dir: target };
}

/**
 * Ensure `<cortexDataDir>/scratch/<safeId>` exists with mode `0o700`.
 * Never throws; returns a tagged result on failure.
 */
export function ensureSessionScratchDir(cortexDataDir: string, sessionId: string): ScratchDirResult {
  const resolved = resolveSessionScratchDir(cortexDataDir, sessionId);
  if (!resolved.ok) return resolved;

  const scratchRoot = resolve(cortexDataDir, SCRATCH_DIR_NAME);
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
 * Safely and idempotently remove `<cortexDataDir>/scratch/<safeId>`.
 * Returns `{ ok: true, removed: false }` if the directory does not exist. Never throws.
 */
export function removeSessionScratchDir(cortexDataDir: string, sessionId: string): RemoveScratchDirResult {
  const resolved = resolveSessionScratchDir(cortexDataDir, sessionId);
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
 * A one-shot remover for a run's scratch directory, for the run's end (success, failure, a build that
 * never starts). `scratchDir` is what {@link withSessionScratchWorkspace} returned: set only when Cortex
 * made the directory itself, so with an explicit workspace or cwd the remover does nothing and a user's
 * directory is never touched. A failed removal is logged, never thrown.
 */
export function scratchRemover(cortexDataDir: string, runId: string, scratchDir: string | undefined): () => void {
  return () => {
    if (scratchDir === undefined) return;
    const removed = removeSessionScratchDir(cortexDataDir, runId);
    if (!removed.ok) cortexLog("warn", "runner", "could not remove the desk run's scratch directory", { runId, reason: removed.reason });
  };
}

/**
 * Determine the `<cortexDataDir>` for scratch workspaces from an explicit option,
 * a file-backed SQLite DB's directory, or the default per-user Cortex data dir.
 */
export function resolveScratchDataDir(
  db: { readonly filename?: string } | undefined,
  explicitDataDir?: string,
): string {
  const trimmedExplicit = explicitDataDir?.trim();
  if (trimmedExplicit) return resolve(trimmedExplicit);
  const filename = typeof db?.filename === "string" ? db.filename.trim() : "";
  if (filename !== "" && filename !== ":memory:") return dirname(resolve(filename));
  return resolveCortexDataDir().dir;
}

/** True when the agent build params already carry an explicit `workspace` or `terminalShellOptions.cwd`. */
export function hasExplicitWorkspaceOrCwd(
  params: Pick<BuildCortexAgentParams, "workspace" | "terminalShellOptions">,
): boolean {
  const workspace = typeof params.workspace === "string" ? params.workspace.trim() : "";
  const cwd = typeof params.terminalShellOptions?.cwd === "string" ? params.terminalShellOptions.cwd.trim() : "";
  return workspace !== "" || cwd !== "";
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
  cortexDataDir: string,
  sessionId: string,
): { readonly params: BuildCortexAgentParams; readonly scratchDir?: string } {
  if (!buildHasTools(params) || hasExplicitWorkspaceOrCwd(params)) {
    return { params };
  }
  const ensured = ensureSessionScratchDir(cortexDataDir, sessionId);
  if (!ensured.ok) {
    return { params };
  }
  return {
    params: { ...params, workspace: ensured.dir },
    scratchDir: ensured.dir,
  };
}

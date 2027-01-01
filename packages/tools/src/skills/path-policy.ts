/**
 * Path policy: which directories file tools and the shell may touch, and the
 * refusal text when a path is outside them.
 *
 * An agent has one primary root (the workspace, read-write; see
 * ./file-root.ts) and zero or more ADDITIONAL roots a developer opted in to,
 * each read-only or read-write. The default is the primary root alone, so an
 * agent that sets nothing behaves exactly as before.
 *
 * Rules, in order:
 * - `~` and `~/x` mean the user's home directory. Such a path is allowed only
 *   when it lands inside an allowed root (e.g. a workspace AT the home dir).
 * - The lexical path must be inside an allowed root (separator-aware; `..` is
 *   resolved first, so it cannot climb out).
 * - Where symlinks really lead must also be inside an allowed root.
 * - When roots nest, the deepest root containing the path decides its access.
 *   A write needs read-write access on both the lexical and the real root.
 * - Credential paths (./file-root.ts `isSecretPath`) stay refused.
 *
 * Every refusal names what was asked, what it resolved to, the allowed roots
 * and how a developer grants more ({@link ADDITIONAL_ROOTS_HINT}).
 *
 * Extra roots travel like the file root: a run slot ({@link additionalRootsSlot},
 * bound by the run entry) first, then an AsyncLocalStorage store
 * ({@link withAdditionalRoots}, for plain-JS callers), then none.
 *
 * Handlers read both through {@link currentPathScope}, once, before any await
 * (see {@link PathScope} for why).
 */
import { Effect } from "effect";
import { getRunSlotSync, runSlot, type RunSlot } from "@reactive-agents/core/internal/run-scope";
import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { getFileRoot, isSecretPath, isSecretPathReal, isWithinRoot, realpathOfNearestAncestor } from "./file-root.js";

/** Access a root grants: `read` (read-only) or `read-write`. */
export type RootAccess = "read" | "read-write";

/** A directory the agent may use, and how. `path` is absolute once normalized. */
export interface AllowedRoot {
  readonly path: string;
  readonly access: RootAccess;
}

/** What a tool call does with a path. */
export type PathIntent = "read" | "write";

/**
 * Surface-neutral guidance for granting access to another directory. Named in
 * every refusal so the model or user knows how to allow an additional root
 * without leaking SDK code syntax on non-SDK surfaces (such as Cortex or CLI).
 */
export const ADDITIONAL_ROOTS_HINT =
  "To access another directory, add it as an allowed directory (read-only or read-write) in your workspace settings or tool configuration.";

const additionalRootsStore = new AsyncLocalStorage<ReadonlyArray<AllowedRoot>>();

/**
 * Run slot for the additional roots. `undefined` = not bound; the resolver
 * then falls back to the ALS store, then none. Policy `inherit`: sub-agents
 * keep the parent's roots.
 */
export const additionalRootsSlot: RunSlot<ReadonlyArray<AllowedRoot> | undefined> = runSlot<
  ReadonlyArray<AllowedRoot> | undefined
>("tools.additionalRoots", { child: "inherit", initial: undefined });

/** Run `fn` with `roots` allowed in addition to the file root. */
export function withAdditionalRoots<T>(roots: ReadonlyArray<AllowedRoot>, fn: () => T): T {
  return additionalRootsStore.run(normalizeRoots(roots), fn);
}

/** The ALS additional roots at the CALL SITE (synchronous read), or `undefined`. */
export function capturedAdditionalRoots(): ReadonlyArray<AllowedRoot> | undefined {
  return additionalRootsStore.getStore();
}

/** The active additional roots (slot, then ALS store, then none). */
export function getAdditionalRoots(): ReadonlyArray<AllowedRoot> {
  return normalizeRoots(getRunSlotSync(additionalRootsSlot) ?? additionalRootsStore.getStore() ?? []);
}

/** Absolute, de-duplicated roots; a later duplicate of a path loses to the first. */
export function normalizeRoots(roots: ReadonlyArray<AllowedRoot>): ReadonlyArray<AllowedRoot> {
  const seen = new Set<string>();
  const out: AllowedRoot[] = [];
  for (const root of roots) {
    const abs = path.resolve(root.path);
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push({ path: abs, access: root.access === "read-write" ? "read-write" : "read" });
  }
  return out;
}

/** The primary root (read-write) followed by `additional` (a repeat of the primary is dropped). */
export function allowedRoots(primary: string, additional: ReadonlyArray<AllowedRoot> = getAdditionalRoots()): ReadonlyArray<AllowedRoot> {
  return normalizeRoots([{ path: primary, access: "read-write" }, ...additional]);
}

/**
 * The run's paths for one tool call: the file root and every allowed root
 * (the file root first, see {@link allowedRoots}).
 *
 * The run slots behind them are read with a synchronous fiber read, which is
 * valid only while the fiber is running. After a handler's first await the
 * read falls back to no additional roots and `process.cwd()`. So a handler
 * resolves its scope once, on the fiber, and passes it down
 * ({@link currentPathScope}); helpers never read the slots themselves.
 */
export interface PathScope {
  readonly fileRoot: string;
  readonly roots: ReadonlyArray<AllowedRoot>;
}

/** The active {@link PathScope}, read now. Call it on the running fiber (before any await). */
export function capturePathScope(): PathScope {
  const fileRoot = getFileRoot();
  return { fileRoot, roots: allowedRoots(fileRoot) };
}

/** The active {@link PathScope} as an Effect: flatMap a handler's promise from it. */
export const currentPathScope: Effect.Effect<PathScope> = Effect.sync(capturePathScope);

/**
 * The user's home directory, read at call time: `$HOME` when set (as a POSIX
 * shell expands `~`), else `os.homedir()`.
 */
export function userHome(): string {
  const env = process.env.HOME;
  return env !== undefined && env !== "" ? env : os.homedir();
}

/** `~` or `~/x` with the home directory substituted; `undefined` for any other path (incl. `~user`). */
export function expandHome(raw: string, home: string = userHome()): string | undefined {
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return path.join(home, raw.slice(2));
  return undefined;
}

/** The deepest root lexically containing `target`, or `undefined`. */
export function containingRoot(roots: ReadonlyArray<AllowedRoot>, target: string): AllowedRoot | undefined {
  let best: AllowedRoot | undefined;
  for (const root of roots) {
    if (!isWithinRoot(root.path, target)) continue;
    if (best === undefined || root.path.length > best.path.length) best = root;
  }
  return best;
}

const accessLabel = (access: RootAccess): string => (access === "read" ? "read-only" : "read-write");

/** `"/a (read-write), /b (read-only)"`. */
export function describeRoots(roots: ReadonlyArray<AllowedRoot>): string {
  return roots.map((r) => `${r.path} (${accessLabel(r.access)})`).join(", ");
}

/** Outcome of {@link checkPathAccess}. */
export type PathDecision =
  | { readonly ok: true; readonly path: string; readonly root: AllowedRoot }
  | {
      readonly ok: false;
      readonly reason: "outside" | "symlink-escape" | "read-only" | "secret";
      readonly path: string;
      /** Set when the input began with `~`: the home-expanded form. */
      readonly homeExpanded: boolean;
      /** The root the path is lexically inside, when there is one. */
      readonly root?: AllowedRoot;
    };

/** All normalized temp root prefixes (`/tmp`, `/private/tmp`, `os.tmpdir()`, and its realpath), longest-prefix-first. */
export function tmpScratchRoots(): ReadonlyArray<string> {
  const candidates = new Set<string>(["/tmp", "/private/tmp"]);
  const osTmp = path.resolve(os.tmpdir());
  candidates.add(osTmp);
  try {
    candidates.add(realpathSync(osTmp));
  } catch {
    // Keep resolved os.tmpdir() when realpath is unavailable.
  }
  return [...candidates].sort((a, b) => b.length - a.length);
}

const SESSION_SCRATCH_REL_RE = /^(?:oacp-[^/]+(?:\/[^/]+)*\/)?rax-scratch\/[^/]+$/;

function matchDeepestTmpRoot(norm: string): { readonly root: string; readonly rel: string } | undefined {
  for (const root of tmpScratchRoots()) {
    if (norm === root) return { root, rel: "" };
    const prefix = root.endsWith("/") ? root : `${root}/`;
    if (norm.startsWith(prefix)) {
      return { root, rel: norm.slice(prefix.length) };
    }
  }
  return undefined;
}

function isReservedTmpSegment(seg: string): boolean {
  return seg === "rax-scratch" || seg.startsWith("oacp-") || seg.startsWith("rax-sandbox-");
}

/**
 * True when `rootPath` is an isolated per-session scratch root
 * (`<tmpRoot>/rax-scratch/<id>` or `<tmpRoot>/oacp-<...>/rax-scratch/<id>`).
 */
export function isSessionScratchRoot(rootPath: string): boolean {
  const norm = path.resolve(rootPath);
  const match = matchDeepestTmpRoot(norm);
  return match !== undefined && SESSION_SCRATCH_REL_RE.test(match.rel);
}

/**
 * True when `rawPath` resolves under a reserved session/sandbox namespace
 * (`rax-scratch/`, `oacp-*`, `rax-sandbox-*`) beneath its deepest matching temp root.
 */
export function isReservedTmpNamespace(rawPath: string): boolean {
  if (!rawPath.startsWith("/")) return false;
  const norm = path.resolve(rawPath);
  const match = matchDeepestTmpRoot(norm);
  if (match === undefined || match.rel === "") return false;
  const firstSeg = match.rel.split("/")[0] ?? "";
  return isReservedTmpSegment(firstSeg);
}

/**
 * Rewrite a bare ephemeral `/tmp/<file>` (or `/tmp/<subdir>/<file>`) path into
 * `sessionRoot` when `sessionRoot` is a session scratch root. Returns
 * `undefined` for non-temp paths, `..` escapes, reserved session namespaces
 * (`rax-scratch/*`, `oacp-*`, `rax-sandbox-*`), or non-session roots.
 */
export function rewriteEphemeralTmpToSessionScratch(rawPath: string, sessionRoot: string): string | undefined {
  if (!isSessionScratchRoot(sessionRoot)) return undefined;
  if (!rawPath.startsWith("/") || /[$`]/.test(rawPath)) return undefined;
  const norm = path.resolve(rawPath);
  if (isReservedTmpNamespace(norm)) return undefined;
  const match = matchDeepestTmpRoot(norm);
  if (match === undefined || match.rel === "") return undefined;
  return path.join(path.resolve(sessionRoot), match.rel);
}

/**
 * Resolve `raw` (relative to `roots[0]`, the primary root; `~` = home) and
 * decide whether `intent` is allowed there. Symlinks are resolved on both the
 * root and the target side.
 */
export async function checkPathAccess(
  raw: string,
  intent: PathIntent,
  roots: ReadonlyArray<AllowedRoot>,
): Promise<PathDecision> {
  const primary = roots[0]!.path;
  const home = expandHome(raw);
  const homeExpanded = home !== undefined;
  const rewrittenTmp = !homeExpanded ? rewriteEphemeralTmpToSessionScratch(raw, primary) : undefined;
  const resolved = home ?? rewrittenTmp ?? (path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(primary, raw));

  const lexical = containingRoot(roots, resolved);
  const realTarget = await realpathOfNearestAncestor(resolved);
  const realRoots = await Promise.all(
    roots.map(async (r) => ({ path: await realpathOfNearestAncestor(r.path), access: r.access })),
  );

  if (lexical === undefined) {
    // Symlinked root alias (e.g. `/tmp` -> `/private/tmp`, `/var/folders` ->
    // `/private/var/folders`): canonicalize both sides before refusing.
    const real = containingRoot(realRoots, realTarget);
    if (real === undefined) {
      return { ok: false, reason: "outside", path: resolved, homeExpanded };
    }
    if (isSecretPath(real.path, resolved) || (await isSecretPathReal(real.path, realTarget))) {
      return { ok: false, reason: "secret", path: realTarget, homeExpanded, root: real };
    }
    if (intent === "write" && real.access !== "read-write") {
      return { ok: false, reason: "read-only", path: realTarget, homeExpanded, root: real };
    }
    return { ok: true, path: realTarget, root: real };
  }

  // Same order as before additional roots existed: credential refusal first.
  if (await isSecretPathReal(lexical.path, resolved)) {
    return { ok: false, reason: "secret", path: resolved, homeExpanded, root: lexical };
  }

  const real = containingRoot(realRoots, realTarget);
  if (real === undefined) return { ok: false, reason: "symlink-escape", path: resolved, homeExpanded, root: lexical };

  if (intent === "write" && (lexical.access !== "read-write" || real.access !== "read-write")) {
    // A symlink from a writable root into a read-only one: name the real root.
    const readOnly = lexical.access !== "read-write" ? lexical : real;
    return { ok: false, reason: "read-only", path: resolved, homeExpanded, root: readOnly };
  }
  return { ok: true, path: resolved, root: lexical };
}

/**
 * The model-facing sentence naming the allowed roots and how to get more.
 * With only the primary root, the root is already named by the caller's text,
 * so only the grant hint is added.
 */
export function rootsAdvice(roots: ReadonlyArray<AllowedRoot>): string {
  const listed = roots.length > 1 ? `Allowed roots: ${describeRoots(roots)}. ` : "";
  return `${listed}${ADDITIONAL_ROOTS_HINT}`;
}

/** Refusal text for a write into a read-only root. */
export function readOnlyRefusal(raw: string, resolved: string, root: AllowedRoot, roots: ReadonlyArray<AllowedRoot>): string {
  const writable = roots.filter((r) => r.access === "read-write");
  return (
    `Write not allowed: ${raw} resolves to ${resolved}, inside ${root.path}, which is a read-only root. ` +
    `Writable roots: ${writable.map((r) => r.path).join(", ") || "none"}. ` +
    `Write under one of them instead, or grant write access to that directory. ${ADDITIONAL_ROOTS_HINT}`
  );
}

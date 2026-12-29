/**
 * File-root sandbox: the directory file-read / file-write / file-edit /
 * list-directory / grep resolve RELATIVE paths against, and confine every
 * path to.
 *
 * Two carriers, because neither alone survives every boundary:
 *
 * - **AsyncLocalStorage** ({@link withFileRoot}) — set by plain-JS callers
 *   (the benchmark harness wraps `agent.run()` in it). Reliable across native
 *   `await`, but NOT across Effect's scheduler: Effect batches fiber
 *   resumptions into one drain, and that drain runs in the ALS context of
 *   whichever fiber started it. Any fiber running outside the root (a daemon,
 *   a leftover from an earlier run) poisons the context, and the tool sees no
 *   root at all. It then fell back to `process.cwd()`, so a benchmark agent's
 *   `parseDate.test.ts` landed at the repo root.
 *
 * - **Run slot** ({@link fileRootSlot}) — carried by the run scope, inherited
 *   by forked fibers and independent of the scheduler. The run entry reads
 *   {@link capturedFileRoot} at a synchronous boundary (where the ALS store is
 *   still correct) and binds it into the slot, so every fiber of the run sees
 *   the same root. Policy `inherit`: sub-agents keep the parent's root.
 *
 * {@link getFileRoot} reads the slot first, then the ALS store, then
 * `process.cwd()` (the documented no-sandbox default).
 */
import { Effect } from "effect";
import { getRunSlot, getRunSlotSync, runSlot, type RunSlot } from "@reactive-agents/core/internal/run-scope";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";

const fileRootStore = new AsyncLocalStorage<string>();

/**
 * Run slot for the file root. `undefined` = not bound; the resolver then
 * falls back to the ALS store, then `process.cwd()`. Bind an ABSOLUTE path.
 */
export const fileRootSlot: RunSlot<string | undefined> = runSlot<string | undefined>("tools.fileRoot", {
  child: "inherit",
  initial: undefined,
});

/** Run `fn` with file-read/file-write rooted at (and confined to) `root`. */
export function withFileRoot<T>(root: string, fn: () => T): T {
  return fileRootStore.run(path.resolve(root), fn);
}

/**
 * The ALS root active at the CALL SITE (synchronous read), or `undefined`
 * when none. The run entry calls this where an ALS-rooted caller hands work
 * to the Effect runtime and binds the result into {@link fileRootSlot}.
 */
export function capturedFileRoot(): string | undefined {
  return fileRootStore.getStore();
}

/**
 * The active file root for relative-path resolution and traversal
 * confinement. Synchronous, so plain helpers can call it; inside a running
 * fiber it reads that run's {@link fileRootSlot}.
 */
export function getFileRoot(): string {
  return getRunSlotSync(fileRootSlot) ?? fileRootStore.getStore() ?? process.cwd();
}

/** The active file root as an Effect (same resolution as {@link getFileRoot}). */
export const currentFileRoot: Effect.Effect<string> = Effect.map(
  getRunSlot(fileRootSlot),
  (bound) => bound ?? fileRootStore.getStore() ?? process.cwd(),
);

/**
 * Separator-aware containment: `candidate` is `base` itself or nested inside
 * it. A sibling that merely shares a string prefix (`/work-secret` vs `/work`)
 * is NOT within.
 */
export function isWithinRoot(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

const secretAccessStore = new AsyncLocalStorage<true>();

/**
 * Run `fn` with the secret-path denylist ({@link isSecretPath}) off. The only
 * way to lift it: an explicit, scoped opt-in by the host application.
 */
export function withSecretPathAccess<T>(fn: () => T): T {
  return secretAccessStore.run(true, fn);
}

/** Path segments (exact names) that hold credentials. */
const SECRET_SEGMENTS: ReadonlySet<string> = new Set([
  ".ssh", ".cortex", ".aws", ".gnupg", "secret.key", "provider-keys.json", "id_rsa", "id_ed25519",
]);

const isSecretSegment = (segment: string): boolean =>
  SECRET_SEGMENTS.has(segment) ||
  segment === ".env" ||
  (segment.startsWith(".env.") && !/\.(example|sample|template)$/.test(segment));

/**
 * True when any segment of `target` (relative to `root` when inside it) names
 * a credential file or directory: `.env`, `.env.*`, `.ssh`, `.cortex`,
 * `secret.key`, `provider-keys.json`, ... File tools refuse these inside the
 * file root so a prompt-injected agent cannot read an app's own secrets.
 */
export function isSecretPath(root: string, target: string): boolean {
  if (secretAccessStore.getStore() === true) return false;
  const rel = path.relative(root, target);
  const shown = isWithinRoot(root, target) ? rel : target;
  const segments = shown.split(/[\\/]+/);
  return segments.some(isSecretSegment) || hasCortexTokenSegments(segments) || hasCliCredentialStore(segments);
}

/**
 * True when `segments` contain `.config` then `gh` or `gws`: the stored login
 * of the GitHub / Google Workspace CLIs. `gh` alone is too common a name to be
 * a secret segment, so only the pair counts.
 */
function hasCliCredentialStore(segments: ReadonlyArray<string>): boolean {
  return segments.some((s, i) => s === ".config" && (segments[i + 1] === "gh" || segments[i + 1] === "gws"));
}

/**
 * True when the absolute or relative `target` names a gh / gws credential
 * store (`.config/gh`, `.config/gws`). Lexical and ignores
 * {@link withSecretPathAccess}: shell-execute reaches these through the CLI's
 * own environment, never by path.
 */
export function isCliCredentialStorePath(target: string): boolean {
  return hasCliCredentialStore(target.split(/[\\/]+/));
}

/**
 * True when `segments` contain `.reactive-agents`, `cortex`, `token` in a row:
 * the Cortex operator token file (`<home>/.reactive-agents/cortex/token`). A
 * `cortex/token` path outside a `.reactive-agents` directory is not matched.
 */
function hasCortexTokenSegments(segments: ReadonlyArray<string>): boolean {
  return segments.some(
    (s, i) => s === ".reactive-agents" && segments[i + 1] === "cortex" && segments[i + 2] === "token",
  );
}

/**
 * True when the absolute or relative `target` names the Cortex operator token
 * file. Pure and lexical, so the shell path guard can use it without I/O; it
 * ignores {@link withSecretPathAccess} because shell-execute never opts in.
 */
export function isCortexTokenPath(target: string): boolean {
  return hasCortexTokenSegments(target.split(/[\\/]+/));
}

/** {@link isSecretPath} on the lexical path and on where symlinks really lead. */
export async function isSecretPathReal(root: string, target: string): Promise<boolean> {
  if (isSecretPath(root, target)) return true;
  const realRoot = await realpathOfNearestAncestor(root);
  return isSecretPath(realRoot, await realpathOfNearestAncestor(target));
}

/**
 * `realpath` of `target`, or, when `target` does not exist yet (a write
 * target), the realpath of its nearest existing ancestor with the missing tail
 * re-appended. Symlinks anywhere in the existing part are resolved, so the
 * result is where the OS would really put the file.
 */
export async function realpathOfNearestAncestor(target: string): Promise<string> {
  return realpathNearestSync(target);
}

/** Symlinks followed before {@link realpathNearestSync} gives up (the OS limit is about 40). */
const MAX_SYMLINK_HOPS = 40;

const SEPARATORS = path.sep === "\\" ? /[\\/]+/ : /\/+/;
const pathComponents = (p: string): string[] => p.split(SEPARATORS).filter((c) => c !== "" && c !== ".");

/**
 * Synchronous {@link realpathOfNearestAncestor}: the one place symlinks are
 * resolved for confinement checks (file tools, the trust-grant safe floor and
 * the read-only shell guard).
 *
 * Walks `target` one component at a time, as the OS does: a symlink is
 * replaced by where it leads (relative links against the directory that holds
 * them), `..` climbs from the REAL directory, and the first missing component
 * ends resolution with the remaining names appended. A DANGLING symlink (a
 * link whose target does not exist) is still followed, so a write through it
 * is placed where the OS would create the file, not where the link sits.
 *
 * `base` resolves a relative `target` (default: the current directory). Never
 * throws. A symlink loop (more than 40 hops) returns the lexical path: no file
 * can be created through a loop, the OS answers ELOOP.
 */
export function realpathNearestSync(target: string, base?: string): string {
  const lexical = path.resolve(base ?? process.cwd(), target);
  const rootOf = (p: string): string => path.parse(p).root;
  let real: string;
  let pending: string[];
  if (path.isAbsolute(target)) {
    real = rootOf(target);
    pending = pathComponents(target.slice(real.length));
  } else {
    real = realpathNearestSync(base ?? process.cwd());
    pending = pathComponents(target);
  }
  pending.reverse();
  let hops = 0;
  let missing = false;
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (name === "..") {
      real = path.dirname(real);
      continue;
    }
    const next = path.join(real, name);
    if (missing) {
      real = next;
      continue;
    }
    let isLink = false;
    try {
      isLink = fs.lstatSync(next).isSymbolicLink();
    } catch {
      missing = true;
      real = next;
      continue;
    }
    if (!isLink) {
      real = next;
      continue;
    }
    if (++hops > MAX_SYMLINK_HOPS) return lexical;
    let link: string;
    try {
      link = fs.readlinkSync(next);
    } catch {
      return lexical;
    }
    if (path.isAbsolute(link)) {
      real = rootOf(link);
      pending.push(...pathComponents(link.slice(real.length)).reverse());
    } else {
      pending.push(...pathComponents(link).reverse());
    }
  }
  return real;
}

/**
 * True when `target` stays inside `root` after resolving symlinks on both
 * sides (the root itself may be a symlink, e.g. `/tmp` on macOS).
 */
export async function isRealpathWithinRoot(root: string, target: string): Promise<boolean> {
  const realRoot = await realpathOfNearestAncestor(root);
  const realTarget = await realpathOfNearestAncestor(target);
  return isWithinRoot(realRoot, realTarget);
}

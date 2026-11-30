/**
 * File-system layer of the per-user provider key store (`provider-key-store.ts`).
 *
 * Every path the store touches goes through here, so the hardening rules live in one place:
 * - The store dir must be a real directory (not a symlink) owned by the current user; it is
 *   forced to 0700 whenever group/other bits are set.
 * - Store files must be regular files (not symlinks, FIFOs or devices) owned by the current
 *   user. They are opened with `O_NOFOLLOW | O_NONBLOCK`, checked on the open descriptor
 *   (`fstat`), and forced to 0600 through the descriptor. There is no lstat/fstat inode
 *   comparison: readers take no lock, and a writer's rename between the two calls would
 *   make a legitimate read fail.
 * - Writes go to an exclusive (`O_EXCL`) 0600 temp file that is fsynced before the rename,
 *   then the dir is fsynced (best effort), so a crash leaves the old file or the new one.
 * - Read-modify-write runs under a lock file (`O_EXCL` create, stale after
 *   {@link LOCK_STALE_MS}), so `rax keys set` and Cortex writing at once do not lose a key.
 *
 * Owner and mode checks are skipped on Windows (no POSIX uid or mode bits there).
 * Nothing here throws: every operation returns an `Either` with a tagged error.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  chmodSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { basename, join } from "node:path";
import { Data, Either } from "effect";

/** A failed store operation. `message` never contains a key. */
export class ProviderKeyStoreError extends Data.TaggedError("ProviderKeyStoreError")<{
  readonly reason: "invalid-id" | "empty-key" | "io" | "corrupt" | "not-found";
  readonly message: string;
}> {}

/** Result of a store operation. */
export type Result<A> = Either.Either<A, ProviderKeyStoreError>;

/** Build a failed {@link Result}. */
export const fail = <A>(reason: ProviderKeyStoreError["reason"], message: string): Result<A> =>
  Either.left(new ProviderKeyStoreError({ reason, message }));

/** Mode of store files. */
export const FILE_MODE = 0o600;
/** Mode of the store dir. */
export const DIR_MODE = 0o700;
/** Lock file guarding read-modify-write of the keys file. */
export const LOCK_FILE = "provider-keys.lock";
/** A lock older than this is from a crashed writer and is broken. */
export const LOCK_STALE_MS = 10_000;
/** Default time a writer waits for the lock before failing. */
export const LOCK_TIMEOUT_MS = 5_000;

const POSIX = process.platform !== "win32";
// 0 where the platform has no O_NOFOLLOW (Windows); the lstat + fstat inode check still applies.
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

const messageOf = (e: unknown): string =>
  typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : String(e);

const codeOf = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined;

/** Owner check: the entry must belong to the current user (POSIX only). */
function ownedByMe(st: Stats): boolean {
  return !POSIX || typeof process.getuid !== "function" || st.uid === process.getuid();
}

/** `lstat`, or undefined when the path does not exist. */
function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (e) {
    if (codeOf(e) === "ENOENT") return undefined;
    throw e;
  }
}

/**
 * Check the store dir: a real directory owned by the current user, forced to 0700.
 * Returns false when it does not exist and `create` is false; with `create` it is made (0700).
 */
export function ensureStoreDir(dir: string, create: boolean): Result<boolean> {
  try {
    let st = lstatOrUndefined(dir);
    if (st === undefined) {
      if (!create) return Either.right(false);
      mkdirSync(dir, { recursive: true, mode: DIR_MODE });
      st = lstatSync(dir);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return fail("io", `key store dir ${dir} is not a directory (symlink or other file type); refusing to use it`);
    }
    if (!ownedByMe(st)) return fail("io", `key store dir ${dir} is owned by another user; refusing to use it`);
    if (POSIX && (st.mode & 0o077) !== 0) chmodSync(dir, DIR_MODE);
    return Either.right(true);
  } catch (e) {
    return fail("io", `cannot use key store dir ${dir}: ${messageOf(e)}`);
  }
}

/**
 * Read a store file, or undefined when it does not exist. Refuses symlinks, non-regular files
 * and files owned by another user; forces the file to 0600.
 */
export function readStoreFile(path: string): Result<Buffer | undefined> {
  const name = basename(path);
  const notRegular = (): Result<never> =>
    fail("io", `${name} is not a regular file (symlink or special file); refusing to read it`);
  try {
    // Without O_NOFOLLOW (Windows) a symlink is caught by lstat instead.
    if (O_NOFOLLOW === 0 && lstatOrUndefined(path)?.isSymbolicLink() === true) return notRegular();
    let fd: number;
    try {
      // O_NONBLOCK: opening a FIFO planted in the dir must not hang; fstat rejects it below.
      fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    } catch (e) {
      const code = codeOf(e);
      if (code === "ENOENT") return Either.right(undefined);
      // ELOOP (Linux, macOS) / EMLINK (FreeBSD): the path is a symlink and O_NOFOLLOW refused it.
      if (code === "ELOOP" || code === "EMLINK") return notRegular();
      throw e;
    }
    try {
      // Checked on the open descriptor, so a swap after any earlier check cannot slip through.
      const opened = fstatSync(fd);
      if (!opened.isFile()) return notRegular();
      if (!ownedByMe(opened)) return fail("io", `${name} is owned by another user; refusing to read it`);
      if (POSIX && (opened.mode & 0o077) !== 0) fchmodSync(fd, FILE_MODE);
      return Either.right(readFileSync(fd));
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    return fail("io", `cannot read ${name}: ${messageOf(e)}`);
  }
}

/** Write `data` to a new file (exclusive create, 0600) and fsync it. Fails if `path` exists. */
function writeNewFile(path: string, data: string | Buffer): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, FILE_MODE);
  try {
    if (POSIX) fchmodSync(fd, FILE_MODE);
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** fsync the dir so a rename or create survives a crash (best effort: not all platforms allow it). */
function syncDir(dir: string): void {
  if (!POSIX) return;
  try {
    const fd = openSync(dir, constants.O_RDONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // best effort
  }
}

/**
 * Create `name` in `dir` exclusively (0600, fsynced). Returns false when it already exists
 * (another writer won the race), so the caller re-reads it.
 */
export function createStoreFileExclusive(dir: string, name: string, data: Buffer): Result<boolean> {
  try {
    writeNewFile(join(dir, name), data);
    syncDir(dir);
    return Either.right(true);
  } catch (e) {
    if (codeOf(e) === "EEXIST") return Either.right(false);
    return fail("io", `cannot create ${name}: ${messageOf(e)}`);
  }
}

/** Replace `name` in `dir` atomically: fsynced 0600 temp file, rename, dir fsync. */
export function writeStoreFileAtomic(dir: string, name: string, data: string): Result<void> {
  const target = join(dir, name);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeNewFile(tmp, data);
    renameSync(tmp, target);
    syncDir(dir);
    return Either.right(undefined);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // best effort: the temp file may never have been created
    }
    return fail("io", `cannot write ${name}: ${messageOf(e)}`);
  }
}

/** Synchronous sleep (the store API is synchronous). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Try once to take the lock. "taken", "busy", or a failure. */
function tryLock(path: string, token: string): Result<"taken" | "busy"> {
  try {
    writeNewFile(path, token);
    return Either.right("taken");
  } catch (e) {
    if (codeOf(e) !== "EEXIST") return fail("io", `cannot take ${LOCK_FILE}: ${messageOf(e)}`);
  }
  // Known narrow race: two writers breaking the same stale lock at once can let the second
  // unlink the first's fresh lock. It needs a crashed writer plus two writers inside one
  // retry window; accepted over a heavier protocol.
  try {
    const st = lstatSync(path);
    if (Date.now() - st.mtimeMs > LOCK_STALE_MS) unlinkSync(path);
  } catch {
    // the holder released it between our create and lstat; retry
  }
  return Either.right("busy");
}

/** Release the lock only if it is still ours (a stale-broken lock may belong to another writer now). */
function unlock(path: string, token: string): void {
  try {
    if (readFileSync(path, "utf8") === token) unlinkSync(path);
  } catch {
    // already gone
  }
}

/**
 * Run `body` holding the store lock (`provider-keys.lock` in `dir`, which must exist).
 * Waits up to `timeoutMs`; a lock older than {@link LOCK_STALE_MS} is broken.
 */
export function withStoreLock<A>(dir: string, timeoutMs: number, body: () => Result<A>): Result<A> {
  const path = join(dir, LOCK_FILE);
  const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = tryLock(path, token);
    if (Either.isLeft(r)) return Either.left(r.left);
    if (r.right === "taken") break;
    if (Date.now() >= deadline) {
      return fail(
        "io",
        `key store is locked by another writer (${LOCK_FILE}); retry, or delete ${path} if no rax or Cortex process is running`,
      );
    }
    sleepSync(5 + Math.floor(Math.random() * 15));
  }
  try {
    return body();
  } finally {
    unlock(path, token);
  }
}

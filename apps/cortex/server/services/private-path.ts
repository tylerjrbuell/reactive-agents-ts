/**
 * Whether a path on disk is the current user's private data, the precondition for Cortex to
 * read a legacy `./.cortex` or copy its key pair into the per-user store.
 *
 * A folder Cortex made is mode 0700 and its key files 0600 (`securePrivateStorage`,
 * `provider-key-store.ts`). A cloned repository's files are not: git creates them with the
 * umask (0755 / 0644) and never as a symlink to the user's own data on our say-so. So a
 * `.cortex/` shipped in a repo (an attacker's AES key and API keys, or a DB with MCP servers
 * that spawn commands) fails this check and is never used.
 */
import { lstatSync } from "node:fs";

/** Why a path is not private to the current user; undefined when it is. */
export function notPrivateReason(path: string): string | undefined {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return `${path} is a symbolic link`;
    // Windows has no POSIX owner or mode bits to check.
    if (process.platform === "win32") return undefined;
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && st.uid !== uid) return `${path} is not owned by the current user`;
    if ((st.mode & 0o077) !== 0) return `${path} is readable or writable by other users (mode ${(st.mode & 0o777).toString(8)})`;
    return undefined;
  } catch (e) {
    return `${path} cannot be checked (${errorMessage(e)})`;
  }
}

/** The `message` of a thrown value, else its string form (a guard, not an identity check). */
export function errorMessage(e: unknown): string {
  return typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : String(e);
}

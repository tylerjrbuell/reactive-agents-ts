/**
 * Extra directories an agent may use besides its workspace: the Lab's "Extra directories" list.
 * One-to-one with the framework's `.withTools({ additionalRoots })` (`AgentConfig.tools.additionalRoots`):
 * `{ path, access? }`, access `read` (the default) or `read-write`. The workspace itself is always
 * read-write. Pure helpers: the editor (`AdditionalRootsField.svelte`) and the run view both read them.
 */

import { addUnique, isListed, removeAt, replaceAt, type ListIssue } from "@reactive-agents/ui-core";

/** How an extra directory may be used. */
export type RootAccess = "read" | "read-write";

/** One extra directory, as stored in the agent config and sent to the server. */
export interface ExtraRoot {
  readonly path: string;
  /** Omitted reads as `"read"` (the framework default). */
  readonly access?: RootAccess;
}

/** What makes two entries the same directory: the path as typed, trimmed. */
const rootKey = (r: ExtraRoot): string => r.path.trim();

/** The access an entry has: `read` unless it says `read-write`. */
export const accessOf = (root: ExtraRoot): RootAccess => (root.access === "read-write" ? "read-write" : "read");

/** Plain-words label for an access value. */
export const accessLabel = (access: RootAccess): string => (access === "read-write" ? "Read and write" : "Read only");

/**
 * The list a stored config holds, as typed values. Entries without a string `path` are dropped and an
 * `access` other than the two known values is left out (it reads as `read`). Order and a repeated
 * path are kept so the editor can flag the repeat; `[]` when the value is not an array.
 */
export function rootsFrom(raw: unknown): ExtraRoot[] {
  if (!Array.isArray(raw)) return [];
  const out: ExtraRoot[] = [];
  for (const entry of raw as readonly unknown[]) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { path, access } = entry as { path?: unknown; access?: unknown };
    if (typeof path !== "string") continue;
    out.push({ path, ...(access === "read" || access === "read-write" ? { access } : {}) });
  }
  return out;
}

/** The list the request body carries: trimmed, empty paths and repeats removed (first wins); `undefined` when none. */
export function rootsBody(roots: readonly ExtraRoot[] | undefined): ExtraRoot[] | undefined {
  const seen = new Set<string>();
  const out: ExtraRoot[] = [];
  for (const r of roots ?? []) {
    const path = r.path.trim();
    if (path === "" || seen.has(path)) continue;
    seen.add(path);
    out.push({ path, ...(r.access ? { access: r.access } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

/** A problem with one entry, in words a person can act on (the list editor's issue shape). */
export type RootIssue = ListIssue;

/**
 * What is wrong with the list: an empty path, a repeat, a `~user` path (only `~` and `~/dir` expand),
 * or a relative path (it would resolve against the Cortex server's directory, not anything shown here).
 */
export function rootIssues(roots: readonly ExtraRoot[]): RootIssue[] {
  const issues: RootIssue[] = [];
  const seen = new Set<string>();
  roots.forEach((r, index) => {
    const p = r.path.trim();
    if (p === "") return void issues.push({ index, message: "Path is empty." });
    if (seen.has(p)) issues.push({ index, message: `${p} is listed twice; the first entry wins.` });
    seen.add(p);
    if (p.startsWith("~") && p !== "~" && !p.startsWith("~/")) {
      issues.push({ index, message: `${p}: only ~ and ~/folder expand; use an absolute path.` });
    } else if (!p.startsWith("/") && !p.startsWith("~") && !/^[A-Za-z]:[\\/]/.test(p)) {
      issues.push({ index, message: `${p} is relative; it would resolve against the Cortex server's directory. Use an absolute path.` });
    }
  });
  return issues;
}

/** True when the list lets the agent change files outside its workspace. */
export const hasWritableRoot = (roots: readonly ExtraRoot[]): boolean => roots.some((r) => accessOf(r) === "read-write");

/** True when `path` (trimmed) is already in the list: `addRoot` ignores it, so the editor says so. */
export const isRootListed = (roots: readonly ExtraRoot[], path: string): boolean => {
  const p = path.trim();
  return p !== "" && isListed(roots, p, rootKey);
};

/** `Add` result: the list with the path appended, or unchanged when it is empty or already there. */
export function addRoot(roots: readonly ExtraRoot[], path: string, access: RootAccess = "read"): ExtraRoot[] {
  const p = path.trim();
  return p === "" ? [...roots] : addUnique(roots, [{ path: p, access }], rootKey);
}

/** The list with entry `index` set to `access`. */
export const setRootAccess = (roots: readonly ExtraRoot[], index: number, access: RootAccess): ExtraRoot[] => {
  const root = roots[index];
  return root === undefined ? [...roots] : replaceAt(roots, index, { path: root.path, access });
};

/** The list without entry `index`. */
export const removeRoot = (roots: readonly ExtraRoot[], index: number): ExtraRoot[] => removeAt(roots, index);

/** One-line summary for a section header: `No extra directories`, `2 extra directories (1 writable)`. */
export function rootsSummary(roots: readonly ExtraRoot[]): string {
  if (roots.length === 0) return "No extra directories";
  const writable = roots.filter((r) => accessOf(r) === "read-write").length;
  const n = `${roots.length} extra ${roots.length === 1 ? "directory" : "directories"}`;
  return writable > 0 ? `${n} (${writable} writable)` : n;
}

/**
 * The roots a run actually had: `run-started.config.builder.tools.additionalRoots` (absolute paths,
 * access always set). `[]` when the run had none or the event carries no such block.
 */
export function runRootsOf(runStartedConfig: unknown): ExtraRoot[] {
  const at = (v: unknown, key: string): unknown => (v && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined);
  return rootsFrom(at(at(at(runStartedConfig, "builder"), "tools"), "additionalRoots"));
}

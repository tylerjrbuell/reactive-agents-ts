/**
 * shell-execute path confinement: every path a command names must stay inside
 * an allowed root (./path-policy.ts): the shell's working directory
 * (read-write) plus any additional roots a developer granted.
 *
 * - Every whitespace-separated token is canonicalized uniformly: quotes and
 *   redirect operators stripped, absolute paths resolved, relative traversal
 *   (`..`) resolved against the working directory.
 * - `~` and `~/x` at the start of an unquoted word mean the user's home. The
 *   shell runs with a scratch HOME, so the command is rewritten to the real
 *   home path, and that path must be inside an allowed root. `~user`, `~+`,
 *   `~-` and a `~` glued to a quote are refused (write the absolute path).
 * - A path inside a read-only root is allowed only when the whole command
 *   provably reads: every segment runs a program in {@link SHELL_READ_PROGRAMS}
 *   and there is no output redirect. The shell cannot tell what an arbitrary
 *   program does with a path, so anything else is refused there.
 *
 * Pure: no I/O. Symlinks are not resolved here (the file tools do that).
 */
import { isAbsolute, resolve } from "node:path";

import { isCliCredentialStorePath, isCortexTokenPath } from "./file-root.js";
import { allowedRoots,containingRoot, rootsAdvice, userHome, type AllowedRoot } from "./path-policy.js";
import { hasOutputRedirect, pathCandidateTokens, shellWords, splitCommandSegments } from "./shell-command-segments.js";

/** Programs that only read the paths they are given (no write option). */
export const SHELL_READ_PROGRAMS: ReadonlySet<string> = new Set([
  "cat", "ls", "head", "tail", "wc", "grep", "diff", "stat", "file", "du",
]);

/** Outcome of {@link checkShellPaths}: the command to run, or the refusal. */
export type ShellPathVerdict = { readonly ok: true; readonly command: string } | { readonly ok: false; readonly error: string };

/** Strip a single matching pair of leading/trailing shell quotes and leading redirect operators. */
function unwrapToken(raw: string): string {
  let tok = raw.replace(/^[<>]+/, "");
  if (
    (tok.startsWith('"') && tok.length > 1) ||
    (tok.startsWith("'") && tok.length > 1)
  ) {
    tok = tok.slice(1);
  }
  if (tok.endsWith('"') || tok.endsWith("'")) {
    tok = tok.slice(0, -1);
  }
  return tok;
}

/** Characters after which an unquoted `~` starts a tilde prefix. */
const TILDE_START = /[\s<>&|;()=:]/;
/** Characters that end an unquoted shell word. */
const WORD_END = /[\s<>&|;()]/;
/** A home path safe to splice into a command unquoted. */
const SAFE_HOME = /^\/[A-Za-z0-9._/@+-]*$/;

type TildeResult =
  | { readonly ok: true; readonly command: string; readonly targets: ReadonlyArray<{ readonly raw: string; readonly path: string }> }
  | { readonly ok: false; readonly raw: string; readonly why: "user-form" | "quoted" | "unsafe-home" };

/**
 * Rewrite unquoted word-initial `~` / `~/…` to `home`, recording each expanded
 * path. Quoted `~` is literal (sh does not expand it) and is left alone.
 */
function expandTildes(command: string, home: string): TildeResult {
  let out = "";
  const targets: { raw: string; path: string }[] = [];
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      if (quote === '"' && ch === "\\" && i + 1 < command.length) {
        out += ch + command[++i]!;
        continue;
      }
      if (ch === quote) quote = null;
      out += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      out += ch + command[++i]!;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    if (ch !== "~" || (i > 0 && !TILDE_START.test(command[i - 1]!))) {
      out += ch;
      continue;
    }
    let end = i + 1;
    while (end < command.length && !WORD_END.test(command[end]!)) end++;
    const raw = command.slice(i, end);
    const next = command[i + 1] ?? "";
    if (next === "'" || next === '"') return { ok: false, raw, why: "quoted" };
    if (next !== "" && next !== "/" && !WORD_END.test(next)) return { ok: false, raw, why: "user-form" };
    if (!SAFE_HOME.test(home)) return { ok: false, raw, why: "unsafe-home" };
    const rest = shellWords(raw.slice(1))[0] ?? "";
    targets.push({ raw, path: resolve(home + rest) });
    out += home;
  }
  return { ok: true, command: out, targets };
}

/**
 * Check every path `command` names against the allowed roots and return the
 * command to run (with `~` expanded) or a refusal naming the roots and the fix.
 *
 * @param scanned - `command` with `/dev/null` redirects blanked (they are exempt).
 */
export function checkShellPaths(
  command: string,
  scanned: string,
  sandboxDir: string,
  additionalRoots: ReadonlyArray<AllowedRoot> = [],
  home: string = userHome(),
): ShellPathVerdict {
  const roots = allowedRoots(sandboxDir, additionalRoots);
  const advice = `Relative paths resolve against ${sandboxDir}. ${rootsAdvice(roots)}`;
  const outside = `outside the sandbox (${sandboxDir})${roots.length > 1 ? " and the additional roots" : ""}`;
  const deny = (error: string): ShellPathVerdict => ({ ok: false, error });

  const tilde = expandTildes(scanned, home);
  if (!tilde.ok) {
    return deny(
      tilde.why === "user-form"
        ? `"${tilde.raw}" is not supported (only ~ and ~/ mean the user's home); write the absolute path instead. ${advice}`
        : tilde.why === "quoted"
          ? `"${tilde.raw}": a ~ glued to a quote is ambiguous; write the absolute path instead (the user's home is ${home}). ${advice}`
          : `"${tilde.raw}": the user's home (${home}) cannot be expanded safely; write the absolute path instead. ${advice}`,
    );
  }

  const readOnlyHits: string[] = [];
  const confine = (shown: string, resolved: string, kind: "absolute" | "relative" | "home"): string | null => {
    const root = containingRoot(roots, resolved);
    if (root === undefined) {
      return kind === "absolute"
        ? `Absolute path "${shown}" is ${outside}. Use a path inside an allowed root. ${advice}`
        : kind === "home"
          ? `"${shown}" means the user's home directory (${resolved}), which is ${outside}. ${advice}`
          : `Relative path "${shown}" escapes outside the sandbox: it resolves to ${resolved}, ${outside}. ${advice}`;
    }
    if (root.access === "read") readOnlyHits.push(`${resolved} (in read-only root ${root.path})`);
    return null;
  };

  const tokenRefusal = (shown: string): string =>
    `"${shown}" is a credential file (Cortex operator token or gh/gws login); shell-execute never reads it.`;
  const isCredentialPath = (p: string): boolean => isCortexTokenPath(p) || isCliCredentialStorePath(p);
  for (const target of tilde.targets) {
    if (isCredentialPath(target.path)) return deny(tokenRefusal(target.raw));
    const issue = confine(target.raw, target.path, "home");
    if (issue !== null) return deny(issue);
  }
  for (const raw of pathCandidateTokens(tilde.command)) {
    const token = unwrapToken(raw);
    if (!token) continue;
    if (isCredentialPath(resolve(sandboxDir, token))) return deny(tokenRefusal(token));
    const issue = isAbsolute(token)
      ? confine(token, resolve(token), "absolute")
      : token.includes("..")
        ? confine(token, resolve(sandboxDir, token), "relative")
        : null;
    if (issue !== null) return deny(issue);
  }

  if (readOnlyHits.length > 0) {
    const programs = splitCommandSegments(tilde.command)
      .map((seg) => shellWords(seg)[0] ?? "")
      .filter((word) => word !== "")
      .map((word) => word.split("/").pop()!);
    const writer = programs.find((p) => !SHELL_READ_PROGRAMS.has(p));
    if (writer !== undefined || hasOutputRedirect(tilde.command)) {
      return deny(
        `Write not allowed: the command names ${readOnlyHits[0]}, and ` +
          `${writer !== undefined ? `"${writer}" may write to it` : "it has an output redirect"}. ` +
          `In a read-only root the shell runs only ${[...SHELL_READ_PROGRAMS].join(", ")}, with no output redirect; ` +
          `for anything else use file-read, list-directory or grep. ${advice}`,
      );
    }
  }

  // The command that runs: the original (its /dev/null redirects intact) with
  // the same `~` words expanded. Blanking never touches a `~`, so this succeeds.
  const run = command === scanned ? tilde : expandTildes(command, home);
  return run.ok ? { ok: true, command: run.command } : deny(`"${run.raw}" could not be expanded. ${advice}`);
}

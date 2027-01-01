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
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { isCliCredentialStorePath, isCortexTokenPath } from "./file-root.js";
import { allowedRoots,containingRoot, rootsAdvice, userHome, type AllowedRoot } from "./path-policy.js";
import { hasOutputRedirect, pathCandidateTokens, shellWords, splitCommandSegments } from "./shell-command-segments.js";

/** Programs that only read the paths they are given (no write option). */
export const SHELL_READ_PROGRAMS: ReadonlySet<string> = new Set([
  "cat", "ls", "head", "tail", "wc", "grep", "diff", "stat", "file", "du",
]);

const TMP_SECRET_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.(ssh|aws|gnupg|kube|docker|azure|git)(\/|$)/,
  /(^|\/)\.config\/(gh|gws)(\/|$)/,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/,
  /(^|\/)\.(netrc|npmrc|pgpass|git-credentials|pypirc|bash_history|zsh_history)$/,
  /(^|\/)\.env(\.[\w.-]+)?$/,
  /(^|\/)(credentials|secrets?)\.(json|ya?ml|toml)$/,
];

function tmpScratchRoots(): ReadonlyArray<string> {
  const candidates = new Set<string>(["/tmp", "/private/tmp"]);
  const osTmp = resolve(tmpdir());
  candidates.add(osTmp);
  try {
    candidates.add(realpathSync(osTmp));
  } catch {
    // Keep resolved os.tmpdir() when realpath is unavailable.
  }
  return [...candidates];
}

function isUnderTmpRoot(normalized: string, roots: ReadonlyArray<string>): boolean {
  return roots.some((root) => {
    const prefix = root.endsWith("/") ? root : `${root}/`;
    return normalized.startsWith(prefix) && normalized.length > prefix.length;
  });
}

/**
 * True when `raw` names a safe scratch file or directory strictly beneath a
 * temp root (`/tmp/`, `/private/tmp/`, or `realpath(os.tmpdir())/`) after
 * normalization (never the temp root itself, never `..` escaping it, never
 * `.git`, and never credential/secret paths). Shared with `shell-command-effect.ts`.
 */
export function isTmpScratchPath(raw: string): boolean {
  if (!raw.startsWith("/") || /[$`]/.test(raw)) return false;
  const normalized = resolve(raw);
  if (!isUnderTmpRoot(normalized, tmpScratchRoots())) return false;
  if (isCortexTokenPath(normalized) || isCliCredentialStorePath(normalized)) return false;
  return !TMP_SECRET_PATTERNS.some((re) => re.test(raw) || re.test(normalized));
}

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
 * Collect leading-slash REST endpoint tokens passed to `gh api` (e.g.
 * `gh api /repos/owner/repo --jq '.full_name'`), counted per occurrence so
 * an unrelated absolute path later in the same command is never exempted.
 */
const GH_API_VALUE_LONG = new Set(["method", "header", "jq", "template", "preview", "hostname", "cache", "field", "raw-field", "input"]);
const GH_API_VALUE_SHORT = "XHfFpqth";

function collectGhApiEndpoints(command: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const seg of splitCommandSegments(command)) {
    const words = shellWords(seg);
    let idx = 0;
    while (idx < words.length && ["if", "then", "else", "elif", "do", "while", "until", "!", "{"].includes(words[idx]!)) idx++;
    if (words[idx]?.split("/").pop() !== "gh" || words[idx + 1] !== "api") continue;
    for (let i = idx + 2; i < words.length; i++) {
      const w = words[i]!;
      if (w === "--") {
        const next = words[i + 1];
        if (next !== undefined && next.startsWith("/") && !next.includes("..")) {
          counts.set(next, (counts.get(next) ?? 0) + 1);
        }
        break;
      }
      if (w.startsWith("--")) {
        const eq = w.indexOf("=");
        const name = eq === -1 ? w.slice(2) : w.slice(2, eq);
        if (eq === -1 && GH_API_VALUE_LONG.has(name)) i++;
        continue;
      }
      if (w.startsWith("-") && w.length > 1) {
        const valueAt = [...w.slice(1)].findIndex((c) => GH_API_VALUE_SHORT.includes(c)) + 1;
        if (valueAt > 0 && w.slice(valueAt + 1) === "") i++;
        continue;
      }
      if (w.startsWith("/") && !w.includes("..")) {
        counts.set(w, (counts.get(w) ?? 0) + 1);
      }
      break;
    }
  }
  return counts;
}

/**
 * Collect leading-slash `sed` script/expression arguments (the arg after
 * `-e`/`--expression`, or the first non-flag positional script arg when no
 * `-e`/`-f` is given), counted per occurrence so actual file operands (e.g.
 * `sed -n '/pat/p' /etc/passwd`) and `-f` script files remain confined.
 */
function collectSedScripts(command: string): Map<string, number> {
  const counts = new Map<string, number>();
  const record = (w: string | undefined): void => {
    if (w !== undefined && w.startsWith("/") && !w.includes("..")) {
      counts.set(w, (counts.get(w) ?? 0) + 1);
    }
  };
  for (const seg of splitCommandSegments(command)) {
    const words = shellWords(seg);
    let idx = 0;
    while (idx < words.length && ["if", "then", "else", "elif", "do", "while", "until", "!", "{"].includes(words[idx]!)) idx++;
    if (words[idx]?.split("/").pop() !== "sed") continue;
    let hasExplicitScript = false;
    for (let i = idx + 1; i < words.length; i++) {
      const w = words[i]!;
      if (w === "--") {
        if (!hasExplicitScript) record(words[i + 1]);
        break;
      }
      if (w === "-e" || w === "--expression") {
        hasExplicitScript = true;
        record(words[++i]);
        continue;
      }
      if (w.startsWith("--expression=")) {
        hasExplicitScript = true;
        continue;
      }
      if (w === "-f" || w === "--file") {
        hasExplicitScript = true;
        i++; // skip script file path (must stay confined)
        continue;
      }
      if (w.startsWith("--file=")) {
        hasExplicitScript = true;
        continue;
      }
      if (w.startsWith("--")) continue;
      if (w.startsWith("-") && w.length > 1) {
        const flags = w.slice(1);
        const eIdx = flags.indexOf("e");
        const fIdx = flags.indexOf("f");
        if (eIdx !== -1 && (fIdx === -1 || eIdx < fIdx)) {
          hasExplicitScript = true;
          if (eIdx === flags.length - 1) record(words[++i]);
          continue;
        }
        if (fIdx !== -1) {
          hasExplicitScript = true;
          if (fIdx === flags.length - 1) i++;
          continue;
        }
        continue;
      }
      if (!hasExplicitScript) record(w);
      break;
    }
  }
  return counts;
}

const AWK_PROGRAMS: ReadonlySet<string> = new Set(["awk", "gawk", "mawk", "nawk"]);

/**
 * Collect leading-slash tokens inside `awk`/`gawk`/`mawk`/`nawk` program
 * strings (the arg after `-e`/`--source`, or the first non-flag positional
 * program arg when no `-f`/`--file`/`-e`/`--source` is given), counted per
 * occurrence so regexes like `'/"region": "emea"/{...}'` are not misread as
 * outside-root paths while file operands and `-f` script files stay confined.
 */
function collectAwkScripts(command: string): Map<string, number> {
  const counts = new Map<string, number>();
  const recordProgram = (prog: string | undefined): void => {
    if (prog === undefined) return;
    for (const raw of pathCandidateTokens(prog)) {
      const tok = unwrapToken(raw);
      if (tok.startsWith("/") && !tok.includes("..")) {
        counts.set(tok, (counts.get(tok) ?? 0) + 1);
      }
    }
  };
  for (const seg of splitCommandSegments(command)) {
    const words = shellWords(seg);
    let idx = 0;
    while (idx < words.length && ["if", "then", "else", "elif", "do", "while", "until", "!", "{"].includes(words[idx]!)) idx++;
    const prog = words[idx]?.split("/").pop();
    if (prog === undefined || !AWK_PROGRAMS.has(prog)) continue;
    let hasExplicitScript = false;
    for (let i = idx + 1; i < words.length; i++) {
      const w = words[i]!;
      if (w === "--") {
        if (!hasExplicitScript) recordProgram(words[i + 1]);
        break;
      }
      if (w === "-e" || w === "--source") {
        hasExplicitScript = true;
        recordProgram(words[++i]);
        continue;
      }
      if (w.startsWith("--source=")) {
        hasExplicitScript = true;
        recordProgram(w.slice("--source=".length));
        continue;
      }
      if (w === "-f" || w === "--file") {
        hasExplicitScript = true;
        i++; // skip script file path (must stay confined)
        continue;
      }
      if (w.startsWith("--file=")) {
        hasExplicitScript = true;
        continue;
      }
      if (w === "-F" || w === "-v" || w === "--field-separator" || w === "--assign") {
        i++; // skip separator or variable assignment value
        continue;
      }
      if (w.startsWith("--")) continue;
      if (w.startsWith("-") && w.length > 1) {
        const flags = w.slice(1);
        const eIdx = flags.indexOf("e");
        const fIdx = flags.indexOf("f");
        if (eIdx !== -1 && (fIdx === -1 || eIdx < fIdx)) {
          hasExplicitScript = true;
          recordProgram(eIdx === flags.length - 1 ? words[++i] : flags.slice(eIdx + 1));
          continue;
        }
        if (fIdx !== -1) {
          hasExplicitScript = true;
          if (fIdx === flags.length - 1) i++;
          continue;
        }
        const valIdx = [...flags].findIndex((c) => c === "F" || c === "v");
        if (valIdx !== -1 && valIdx === flags.length - 1) i++;
        continue;
      }
      if (!hasExplicitScript) recordProgram(w);
      break;
    }
  }
  return counts;
}

/**
 * Collect safe `/tmp/...` scratch tokens from output redirects (`> /tmp/x`),
 * `mkdir` positional targets, and scoped read-program (`SHELL_READ_PROGRAMS`)
 * positional operands — counted per occurrence so unrelated write options (e.g.
 * `sort --output=/tmp/x`, `sort -o/tmp/x`, `mv a /tmp/b`) and standalone reads
 * of unrelated `/tmp/...` files remain strictly confined.
 *
 * A `SHELL_READ_PROGRAMS` operand under `/tmp/` is exempted only when that path
 * (or an ancestor directory) was already written/created by a redirect or `mkdir`
 * earlier in the same command, or when its normalized path starts with `/tmp/rax-`.
 */
function collectTmpScratchTokens(command: string): Map<string, number> {
  const counts = new Map<string, number>();
  const createdPaths = new Set<string>();
  const bump = (tok: string | undefined, recordCreated = false): void => {
    if (tok !== undefined && isTmpScratchPath(tok)) {
      counts.set(tok, (counts.get(tok) ?? 0) + 1);
      if (recordCreated) createdPaths.add(resolve(tok));
    }
  };
  const isReadableTmpScratch = (tok: string): boolean => {
    if (!isTmpScratchPath(tok)) return false;
    const norm = resolve(tok);
    for (const root of tmpScratchRoots()) {
      const prefix = root.endsWith("/") ? root : `${root}/`;
      if (norm.startsWith(`${prefix}rax-`)) return true;
    }
    if (createdPaths.has(norm)) return true;
    for (const dir of createdPaths) {
      if (norm.startsWith(`${dir}/`)) return true;
    }
    return false;
  };
  for (const seg of splitCommandSegments(command)) {
    // 1. Scan unquoted output redirect targets (`>`, `>>`, `>|`, `&>`, `\d+>`).
    let q: "'" | '"' | null = null;
    for (let i = 0; i < seg.length; i++) {
      const ch = seg[i]!;
      if (q !== null) {
        if (ch === q) q = null;
        else if (q === '"' && ch === "\\") i++;
        continue;
      }
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        q = ch;
        continue;
      }
      if (ch !== ">") continue;
      let end = i + 1;
      const next = seg[end];
      if (next === ">" || next === "|") end++;
      else if (next === "&") {
        if (/^(\d+|-)/.test(seg.slice(end + 1))) continue;
        end++;
      }
      let w = end;
      while (seg[w] === " " || seg[w] === "\t") w++;
      let we = w;
      let tq: "'" | '"' | null = null;
      while (we < seg.length) {
        const c = seg[we]!;
        if (tq !== null) {
          if (c === tq) tq = null;
          else if (tq === '"' && c === "\\") we++;
        } else if (c === "\\") we++;
        else if (c === "'" || c === '"') tq = c;
        else if (/[\s<>&|;()]/.test(c)) break;
        we++;
      }
      bump(shellWords(seg.slice(w, Math.min(we, seg.length)))[0], true);
      i = we - 1;
    }

    // 2. Positional `/tmp/...` operands for `mkdir` and scoped `SHELL_READ_PROGRAMS`.
    const words = shellWords(seg);
    let idx = 0;
    while (idx < words.length && ["if", "then", "else", "elif", "do", "while", "until", "!", "{"].includes(words[idx]!)) idx++;
    const prog = words[idx]?.split("/").pop();
    if (prog !== "mkdir" && (prog === undefined || !SHELL_READ_PROGRAMS.has(prog))) continue;
    for (let i = idx + 1; i < words.length; i++) {
      const w = words[i]!;
      if (w === "--") continue;
      if (w.startsWith("-")) continue;
      if (w.startsWith(">") || w.startsWith("<")) continue;
      if (prog === "mkdir") {
        bump(w, true);
      } else if (isReadableTmpScratch(w)) {
        bump(w, false);
      }
    }
  }
  return counts;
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
  const ghApiEndpoints = collectGhApiEndpoints(tilde.command);
  const sedScripts = collectSedScripts(tilde.command);
  const awkScripts = collectAwkScripts(tilde.command);
  const tmpScratchTokens = collectTmpScratchTokens(tilde.command);
  for (const raw of pathCandidateTokens(tilde.command)) {
    const token = unwrapToken(raw);
    if (!token || token === "/dev/null") continue;
    if (isCredentialPath(resolve(sandboxDir, token))) return deny(tokenRefusal(token));
    if (isAbsolute(token) && !token.includes("..")) {
      const remainingGh = ghApiEndpoints.get(token) ?? 0;
      if (remainingGh > 0) {
        ghApiEndpoints.set(token, remainingGh - 1);
        continue;
      }
      const remainingSed = sedScripts.get(token) ?? 0;
      if (remainingSed > 0) {
        sedScripts.set(token, remainingSed - 1);
        continue;
      }
      const remainingAwk = awkScripts.get(token) ?? 0;
      if (remainingAwk > 0) {
        awkScripts.set(token, remainingAwk - 1);
        continue;
      }
      const remainingTmp = tmpScratchTokens.get(token) ?? 0;
      if (remainingTmp > 0 && containingRoot(roots, resolve(token)) === undefined) {
        tmpScratchTokens.set(token, remainingTmp - 1);
        continue;
      }
    }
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

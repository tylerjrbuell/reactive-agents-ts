/**
 * Deterministic, fail-closed effect classifier for one shell command line.
 *
 * `classifyShellCommand` answers "what could this command do?" with a
 * {@link ToolEffect} so the kernel approval gate can treat `ls` and `rm` the
 * same way it treats any other tool call. It is pure: no I/O, no model call,
 * no Effect. Anything it cannot prove safe is `"unknown"` or `"destructive"`;
 * it never guesses `"read"` or `"write"`.
 *
 * Precedence across segments (split on newline, `&&`, `||`, `;`, `|`, `&`):
 * destructive > unknown > write > read.
 *
 * - `read`: every segment runs a program on the read allow-list with no output
 *   redirect, no expansion that runs code, and no secret path.
 * - `write`: every segment is a known workspace-local mutation (`mkdir`, `cp`,
 *   `git commit`, `> file`, ...) and every path stays inside the workspace roots.
 * - `destructive`: deletes, publishes, pushes, changes permissions, writes
 *   outside the workspace roots or into `.git`, or hides a command inside a
 *   wrapper, `find -exec`, `$(...)`, `eval` or `sh -c`.
 * - `unknown`: everything else, including every code runner (`bun`, `node`,
 *   `python`, `npm`, ...) unless the caller trusts it with
 *   {@link ShellCommandEffectGrants.trustedCommands}.
 *
 * Reuses the parsing in `shell-command-segments.ts`, the rule matching in
 * `shell-command-rules.ts` and the git/gh read allow-list in
 * `shell-git-readonly.ts`.
 */
import { posix } from "node:path";

import type { ToolEffect } from "../read-only.js";
import { RUNNER_PROGRAMS, segmentMatchesCommandRules } from "./shell-command-rules.js";
import {
  findBalancedParenEnd,
  isRedirectAmpersand,
  pathCandidateTokens,
  shellWords,
  splitCommandSegments,
  splitLines,
  splitTopLevelSegments,
} from "./shell-command-segments.js";
export { splitLines, splitTopLevelSegments } from "./shell-command-segments.js";
import { readOnlyGitDenial } from "./shell-git-readonly.js";
import { heredocBodyExpansion, parseHeredoc } from "./shell-heredoc.js";
import { awkDenial, sedDenial } from "./shell-program-guard.js";
import { isReservedTmpNamespace, isSessionScratchRoot, rewriteEphemeralTmpToSessionScratch } from "./path-policy.js";
import { isTmpScratchPath } from "./shell-path-guard.js";
import { isAllowedShellEnvKey } from "./shell-run-config.js";
import { MAX_READ_ONLY_SLEEP_SECONDS, parseLiteralSleepSeconds } from "./shell-sleep.js";
import {
  collectLocalBindings,
  isAssignmentRhs,
  isBoundSleepArgs,
  stripCaseArmPrefix,
  stripCaseHeader,
  type LocalBindings,
} from "./shell-local-vars.js";
import { classifyNetworkCommand } from "./shell-network-effect.js";
import { classifyInlineReadScript } from "./shell-inline-script.js";

/** What the caller grants the classifier. Every field is optional. */
export interface ShellCommandEffectGrants {
  /** Absolute directories a write may touch. Relative paths that stay under the working directory are always inside. */
  readonly workspaceRoots?: readonly string[];
  /** Command rules (`"bun test"`, `"npm run build"`) a human trusts: an otherwise unknown command that matches is `"write"`. */
  readonly trustedCommands?: readonly string[];
  /** Command rules known to only read: an otherwise unknown command that matches is `"read"`. */
  readonly readSafeCommands?: readonly string[];
  /** Effect of each `rax cortex <noun> <verb>` operation, keyed `"<noun> <verb>"`. An operation not listed is `"unknown"`. */
  readonly cortexOpEffects?: Readonly<Record<string, ToolEffect>>;
  /** Allow pure read-only network GET/HEAD (`curl`/`wget`) to classify as `"read"`. Default `true`; set `false` to classify as `"unknown"`. */
  readonly allowNetworkRead?: boolean;
  /** Allow statically proven read-only inline scripts (`python3 -c`, `node -e`, `bun -e`) to classify as `"read"`. Default `true`; set `false` for strict read-only shells. */
  readonly allowInlineScriptRead?: boolean;
}

/** The typed result of {@link classifyShellCommand}. */
export interface ShellCommandClassification {
  readonly effect: ToolEffect;
  /** One sentence saying why. */
  readonly reason: string;
  /** The segment that decided the effect (the first one for `"read"`). */
  readonly matchedSegment?: string;
  /** Stable label of the rule that decided it, for diagnostics (`"destructive-program:rm"`). */
  readonly matchedRule?: string;
}

interface Verdict {
  readonly effect: ToolEffect;
  readonly rule: string;
  readonly reason: string;
  readonly segment?: string;
  /** An unknown that comes only from the program being unlisted: trusted rules may lift it. */
  readonly liftable?: boolean;
}

interface Ctx {
  readonly grants: ShellCommandEffectGrants;
  readonly roots: readonly string[];
  readonly depth: number;
  readonly inCommandSub: boolean;
  readonly bindings: LocalBindings;
  cwdOutside: boolean;
  caseDepth: number;
}

const MAX_NESTING_DEPTH = 3;

const RANK: Readonly<Record<ToolEffect, number>> = { read: 0, write: 1, unknown: 2, destructive: 3 };
const verdict = (effect: ToolEffect, rule: string, reason: string, liftable = false): Verdict => ({ effect, rule, reason, liftable });
const worse = (a: Verdict | undefined, b: Verdict): Verdict => (a === undefined || RANK[b.effect] > RANK[a.effect] ? b : a);
const unlisted = (name: string): Verdict => verdict("unknown", `unlisted-program:${name}`, `"${name}" is not on a read or write allow-list`, true);

const DESTRUCTIVE_PROGRAMS: ReadonlySet<string> = new Set([
  "rm", "rmdir", "unlink", "shred", "truncate", "dd", "fdisk", "parted", "chmod", "chown", "chgrp", "chattr", "setfacl",
  "sudo", "su", "doas", "docker", "podman", "kubectl", "kill", "pkill", "killall", "systemctl", "service", "shutdown",
  "reboot", "halt", "poweroff", "mount", "umount", "crontab", "passwd", "useradd", "userdel", "usermod", "iptables", "eval",
]);

const READ_PROGRAMS: ReadonlySet<string> = new Set([
  "ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "diff", "jq", "cut", "tr", "pwd", "which", "basename",
  "dirname", "stat", "file", "du", "df", "echo", "printf", "test", "[", "[[", "]]", "read", "break", "continue",
  "true", "false", ":", "seq", "whoami", "uname",
  "hostname", "id", "uptime", "nproc", "free", "tree", "realpath", "readlink", "nl", "tac", "rev", "column", "fold",
  "paste", "comm", "join", "md5sum", "sha1sum", "sha256sum", "cksum", "type",
]);

const WRITE_PROGRAMS: ReadonlySet<string> = new Set(["mkdir", "cp", "mv", "touch"]);

const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["npm", "yarn", "pnpm", "bun", "cargo", "gem", "twine"]);
const PUBLISH_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "publish", "unpublish", "deprecate", "dist-tag", "owner", "access", "token", "adduser", "login", "logout", "push", "upload", "yank",
]);
const CONTROL_KEYWORDS: ReadonlySet<string> = new Set(["if", "then", "else", "elif", "do", "while", "until", "for", "!", "{"]);
const NEUTRAL_KEYWORDS: ReadonlySet<string> = new Set(["done", "fi", "esac", "}"]);
const DELIMITER_KEYWORDS: ReadonlySet<string> = new Set(["do", "then", "else", "fi", "done", "esac"]);
const SPECIAL_PROGRAMS: ReadonlySet<string> = new Set([
  "git", "gh", "find", "sed", "awk", "tee", "sort", "uniq", "date", "rg", "curl", "wget", "rax", "cd", "pushd", "popd", "command", "base64", "sleep", "exit", "return",
]);

const SECRET_PATHS: readonly RegExp[] = [
  /(^|\/)\.(ssh|aws|gnupg|kube|docker|azure)(\/|$)/,
  /(^|\/)\.config\/(gh|gws)(\/|$)/,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/,
  /(^|\/)\.(netrc|npmrc|pgpass|git-credentials|pypirc|bash_history|zsh_history)$/,
  /(^|\/)\.env(\.[\w.-]+)?$/,
  /^\/etc\/(shadow|gshadow|sudoers|ssh)/,
  /^\/proc\/[^/]*\/(environ|mem)$/,
  /(^|\/)(credentials|secrets?)\.(json|ya?ml|toml)$/,
];

const quote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;
const isKnownProgram = (name: string): boolean =>
  DESTRUCTIVE_PROGRAMS.has(name) || READ_PROGRAMS.has(name) || WRITE_PROGRAMS.has(name) || RUNNER_PROGRAMS.has(name) ||
  SPECIAL_PROGRAMS.has(name) || SHELLS.has(name) || PACKAGE_MANAGERS.has(name);

/** True when a `$(...)` starting at `idx` in `seg` occupies position-0 command position. */
function isSubstitutionPositionZero(seg: string, idx: number): boolean {
  const prefix = seg.slice(0, idx);
  // Strip any unclosed opening double quote right before `$(`
  const cleaned = prefix.replace(/"$/, "");
  const words = shellWords(cleaned);
  let i = 0;
  while (i < words.length && CONTROL_KEYWORDS.has(words[i]!)) i++;
  // Leading VAR=val words stay before command position, unless the current token itself has `=`
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) {
    // If `$(...)` is glued to the end of `VAR=...`, it is in value position, not position-0
    if (i === words.length - 1 && !/\s$/.test(cleaned)) return false;
    i++;
  }
  return i >= words.length;
}

/** Split one segment on a lone `&` (background) outside quotes and parens. */
function splitBackground(segment: string): { readonly parts: string[]; readonly background: boolean } {
  const parts: string[] = [];
  let current = "";
  let background = false;
  let q: "'" | '"' | null = null;
  let parenDepth = 0;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (q === "'") {
      if (ch === "'") q = null;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      current += ch + segment[++i]!;
      continue;
    }
    if (ch === "$" && segment[i + 1] === "(") {
      parenDepth++;
      current += "$(";
      i++;
      continue;
    }
    if (q === '"') {
      if (ch === '"') q = null;
      else if (ch === ")" && parenDepth > 0) parenDepth--;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') q = ch;
    else if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    if (ch === "&" && q === null && parenDepth === 0 && !isRedirectAmpersand(segment, i)) {
      background = true;
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return { parts: parts.map((p) => p.trim()).filter((p) => p !== ""), background };
}

interface Scan {
  /** The segment with every redirect (and fd dup) blanked out. */
  readonly stripped: string;
  readonly hazard?: Verdict;
  readonly hadSubshell: boolean;
  readonly outTargets: readonly string[];
  readonly inTargets: readonly string[];
}

/**
 * One quote- and escape-aware pass: recursively classifies balanced `$(...)`
 * and `(...)` spans (max nesting depth 3), flags backticks/process-substitution/
 * heredocs, and blanks redirects so the program words can be read on their own.
 */
function scanSegment(seg: string, ctx: Ctx): Scan {
  const chars = seg.split("");
  const outTargets: string[] = [];
  const inTargets: string[] = [];
  let hazard: Verdict | undefined;
  let hadSubshell = false;
  const flag = (effect: ToolEffect, rule: string, reason: string): void => {
    hazard = worse(hazard, verdict(effect, rule, reason));
  };
  let q: "'" | '"' | null = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "`") {
      flag("destructive", "command-substitution", "backtick command substitution is destructive");
      continue;
    }
    if (ch === "$" && seg[i + 1] === "(") {
      const end = findBalancedParenEnd(seg, i + 1);
      if (end === -1) {
        flag("destructive", "unbalanced-substitution", "unbalanced command substitution $(...)");
        break;
      }
      if (ctx.depth >= MAX_NESTING_DEPTH) {
        flag("destructive", "nesting-depth-exceeded", "command substitution nesting exceeds max depth 3");
      } else if (isSubstitutionPositionZero(seg, i)) {
        flag("destructive", "dynamic-command-word", "command substitution in command position");
      } else {
        const inner = seg.slice(i + 2, end).trim();
        const innerRes = classifyShellCommandInternal(inner, ctx.grants, ctx.depth + 1, !isAssignmentRhs(seg, i), ctx.bindings);
        flag(innerRes.effect, innerRes.matchedRule ?? "command-substitution", innerRes.reason);
      }
      chars[i] = "_";
      for (let k = i + 1; k <= end && k < chars.length; k++) chars[k] = " ";
      i = end;
      continue;
    }
    if (q === '"') {
      if (ch === '"') q = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      continue;
    }
    if ((ch === "<" || ch === ">") && seg[i + 1] === "(") {
      flag("destructive", "process-substitution", "process substitution runs a command the classifier cannot see");
      continue;
    }
    if (ch === "(") {
      const end = findBalancedParenEnd(seg, i);
      if (end === -1) {
        flag("destructive", "unbalanced-subshell", "unbalanced subshell group (...)");
        break;
      }
      if (ctx.depth >= MAX_NESTING_DEPTH) {
        flag("destructive", "nesting-depth-exceeded", "subshell nesting exceeds max depth 3");
      } else {
        hadSubshell = true;
        const inner = seg.slice(i + 1, end).trim();
        const innerRes = classifyShellCommandInternal(inner, ctx.grants, ctx.depth + 1, ctx.inCommandSub, ctx.bindings);
        flag(innerRes.effect, innerRes.matchedRule ?? "subshell-group", innerRes.reason);
      }
      for (let k = i; k <= end && k < chars.length; k++) chars[k] = " ";
      i = end;
      continue;
    }
    if (ch === ")") {
      flag("destructive", "unbalanced-subshell", "unmatched closing parenthesis");
      continue;
    }
    if (ch === "<" && seg[i + 1] === "<") {
      if (seg[i + 2] === "<") {
        let start = i;
        while (start > 0 && /\d/.test(seg[start - 1]!)) start--;
        if (start < i && start > 0 && !/[\s;&|(]/.test(seg[start - 1]!)) start = i;
        let w = i + 3;
        while (seg[w] === " " || seg[w] === "\t") w++;
        let we = w;
        let tq: "'" | '"' | null = null;
        while (we < seg.length) {
          const c = seg[we]!;
          if (tq === "'") { if (c === "'") tq = null; we++; continue; }
          if (c === "\\" && we + 1 < seg.length) { we += 2; continue; }
          if (c === "`") {
            flag("destructive", "command-substitution", "backtick command substitution is destructive");
            const btEnd = seg.indexOf("`", we + 1);
            we = btEnd === -1 ? seg.length : btEnd + 1;
            continue;
          }
          if (c === "$" && seg[we + 1] === "(") {
            const subEnd = findBalancedParenEnd(seg, we + 1);
            if (subEnd === -1) { flag("destructive", "unbalanced-substitution", "unbalanced command substitution $(...)"); we = seg.length; break; }
            if (ctx.depth >= MAX_NESTING_DEPTH) flag("destructive", "nesting-depth-exceeded", "command substitution nesting exceeds max depth 3");
            else {
              const innerRes = classifyShellCommandInternal(seg.slice(we + 2, subEnd).trim(), ctx.grants, ctx.depth + 1, true, ctx.bindings);
              flag(innerRes.effect, innerRes.matchedRule ?? "command-substitution", innerRes.reason);
            }
            we = subEnd + 1;
            continue;
          }
          if (tq === '"') { if (c === '"') tq = null; we++; continue; }
          if (c === "'" || c === '"') { tq = c; we++; continue; }
          if (/[\s<>&|;()]/.test(c)) break;
          we++;
        }
        if (we === w) flag("unknown", "dangling-redirect", "a here-string has no target word");
        for (let k = start; k < Math.min(we, chars.length); k++) chars[k] = " ";
        i = we - 1;
        continue;
      }
      flag("unknown", "heredoc", "a here-document carries text the classifier does not parse");
      while (seg[i + 1] === "<") i++;
      continue;
    }
    if (ch !== ">" && ch !== "<") continue;

    let start = i;
    if (ch === ">" && seg[i - 1] === "&") start = i - 1;
    else {
      let d = i;
      while (d > 0 && /\d/.test(seg[d - 1]!)) d--;
      if (d < i && (d === 0 || /[\s;&|(]/.test(seg[d - 1]!))) start = d;
    }
    let end = i + 1;
    const next = seg[end];
    if (ch === ">" && (next === ">" || next === "|")) end++;
    else if (next === "&") {
      const dup = /^(\d+|-)/.exec(seg.slice(end + 1));
      if (dup !== null) {
        const stop = end + 1 + dup[0].length;
        for (let k = start; k < stop; k++) chars[k] = " ";
        i = stop - 1;
        continue;
      }
      end++;
    } else if (ch === "<" && next === ">") end++;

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
    const target = shellWords(seg.slice(w, Math.min(we, seg.length)))[0] ?? "";
    if (target === "") flag("unknown", "dangling-redirect", "a redirect has no target word");
    else (ch === ">" ? outTargets : inTargets).push(target);
    for (let k = start; k < Math.min(we, chars.length); k++) chars[k] = " ";
    i = we - 1;
  }
  return { stripped: chars.join(""), hazard, hadSubshell, outTargets, inTargets };
}

type PathStatus = "in" | "out" | "dynamic" | "git";

/** Where a path a command writes lands, relative to the workspace roots. */
function pathStatus(path: string, ctx: Ctx): PathStatus {
  if (/[$`]/.test(path)) return "dynamic";
  if (path.startsWith("~")) return "out";
  const normal = posix.normalize(path);
  if (/(^|\/)\.git(\/|$)/.test(normal)) return "git";
  if (path.startsWith("/")) {
    return ctx.roots.some((r) => normal === r || normal.startsWith(r.endsWith("/") ? r : `${r}/`)) ? "in" : "out";
  }
  return ctx.cwdOutside || normal === ".." || normal.startsWith("../") ? "out" : "in";
}

/** The words of `args` that name a path: positionals, `--opt=value` values and glued `-oPATH` values. */
function pathArgs(args: readonly string[]): string[] {
  return args.flatMap((a) => {
    if (!a.startsWith("-")) return [a];
    if (a.startsWith("--")) return a.includes("=") ? [a.slice(a.indexOf("=") + 1)] : [];
    const glued = /(\/|~|\.\.).*/.exec(a);
    return glued === null ? [] : [glued[0]];
  });
}

/** The effect of writing every path in `paths` (write, or worse when one escapes the roots). */
function writePaths(paths: readonly string[], ctx: Ctx, what: string): Verdict {
  let result = verdict("write", `workspace-write:${what}`, `${what} changes files inside the workspace`);
  for (const p of paths) {
    const status = pathStatus(p, ctx);
    if (status === "in") continue;
    result = worse(
      result,
      status === "dynamic"
        ? verdict("unknown", `dynamic-path:${what}`, `${what} writes "${p}", a path built by expansion`)
        : verdict("destructive", status === "git" ? `git-internal-write:${what}` : `outside-workspace-write:${what}`,
            status === "git" ? `${what} writes "${p}" inside .git (config and hooks run code)` : `${what} writes "${p}", outside the workspace roots`),
    );
  }
  return result;
}

const mentionsSecret = (tokens: readonly string[]): string | undefined =>
  tokens.find((t) => SECRET_PATHS.some((re) => re.test(t)));

/** `git` global options and subcommand. */
function gitVerdict(args: readonly string[], ctx: Ctx): Verdict {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    const o = args[i]!;
    if (o === "-c" || /^-c./.test(o) || o.startsWith("--config-env") || o.startsWith("--exec-path")) {
      return verdict("destructive", "git-config-override", "git -c / --exec-path can name a command git then runs");
    }
    if (["--git-dir", "--work-tree", "--namespace", "--super-prefix", "--attr-source"].some((n) => o.startsWith(n))) {
      return verdict("unknown", "git-redirected-repo", `git ${o} points git at a repository the classifier cannot place`);
    }
    if (o === "-C") i += 2;
    else if (["--no-pager", "-P", "--no-optional-locks", "--paginate", "-p", "--bare", "--no-replace-objects"].includes(o)) i++;
    else return verdict("unknown", "git-global-option", `git option "${o}" is not modelled`);
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === undefined || sub === "--version") return verdict("read", "git-read:version", "git prints its version");
  if (rest.some((w) => /^--(upload-pack|receive-pack|exec)\b/.test(w))) {
    return verdict("destructive", "git-exec-option", `git ${sub} names a program git runs`);
  }
  const positional = rest.filter((w) => !w.startsWith("-"));
  const has = (...flags: string[]): boolean => rest.some((w) => flags.includes(w));
  if (readOnlyGitDenial(["git", ...args].map(quote).join(" ")) === null) {
    return sub === "fetch"
      ? verdict("write", "git-write:fetch", "git fetch updates remote-tracking refs")
      : verdict("read", `git-read:${sub}`, `git ${sub} only reads the repository`);
  }
  const destructive = (why: string): Verdict => verdict("destructive", `git-destructive:${sub}`, `git ${sub}: ${why}`);
  const write = (): Verdict => verdict("write", `git-write:${sub}`, `git ${sub} changes the local repository`);
  switch (sub) {
    case "push": return destructive("it changes a remote");
    case "clean": case "rebase": case "rm": case "filter-branch": case "prune": case "reflog": case "gc":
      return destructive("it discards or rewrites history or files");
    case "reset":
      return has("--hard", "--merge", "--keep") ? destructive("--hard discards work") : write();
    case "config":
      return has("--list", "-l", "--get", "--get-all", "--get-regexp") ||
        (positional.length <= 1 && !has("--add", "--unset", "--unset-all", "--replace-all", "--edit", "-e", "--rename-section", "--remove-section"))
        ? verdict("read", "git-read:config", "git config reads a setting")
        : destructive("it can store an alias or hook command in the config");
    case "branch": case "tag":
      return has("-D", "-d", "--delete", "-f", "--force", "-M", "-m") ? destructive("it deletes or moves a ref") : write();
    case "stash":
      return positional[0] === "drop" || positional[0] === "clear" ? destructive("it drops stashed work") : write();
    case "checkout":
      return has("-f", "--force", "--", "-B", ".") || positional.includes(".")
        ? destructive("it can overwrite working-tree files")
        : write();
    case "switch":
      return has("-f", "--force", "--discard-changes", "-C", "--force-create") ? destructive("it discards changes") : write();
    case "add": case "restore": case "mv":
      return worse(write(), writePaths(pathArgs(rest), ctx, `git ${sub}`));
    case "clone": {
      if (
        rest.some(
          (w) =>
            w === "-c" ||
            /^-c./.test(w) ||
            w === "--config" ||
            w.startsWith("--config=") ||
            w === "-u" ||
            /^-[lsqvn]*u/.test(w) ||
            w.startsWith("--template") ||
            w.startsWith("--separate-git-dir"),
        )
      ) {
        return destructive("git clone config/upload-pack/template option runs code or redirects git dir");
      }
      const clonePositional: string[] = [];
      const valueFlags = new Set([
        "-b", "--branch", "--depth", "-o", "--origin", "--filter", "-j", "--jobs",
        "--shallow-since", "--shallow-exclude", "--reference", "--reference-if-able",
      ]);
      for (let k = 0; k < rest.length; k++) {
        const w = rest[k]!;
        if (w === "--") {
          clonePositional.push(...rest.slice(k + 1));
          break;
        }
        if (w.startsWith("-")) {
          if (valueFlags.has(w)) k++;
          continue;
        }
        clonePositional.push(w);
      }
      const targetDir = clonePositional[1] ?? ".";
      return writePaths([targetDir], ctx, "git clone");
    }
    case "commit": case "init":
      return write();
    default:
      return verdict("unknown", `git-unlisted:${sub}`, `git ${sub} is not a modelled subcommand`);
  }
}

function ghVerdict(args: readonly string[]): Verdict {
  if (args[0] === "auth" && args[1] === "status" && !args.some((a) => a === "--show-token" || a === "-t")) {
    return verdict("read", "gh-read:auth-status", "gh auth status prints login state without the token");
  }
  if (readOnlyGitDenial(["gh", ...args].map(quote).join(" ")) === null) return verdict("read", "gh-read", "gh only reads");
  return args.some((w) => ["delete", "merge", "close", "archive", "transfer"].includes(w))
    ? verdict("destructive", "gh-destructive", "gh changes or removes remote state")
    : verdict("unknown", "gh-unlisted", "gh command is not read-only");
}

function sedVerdict(args: readonly string[], ctx: Ctx): Verdict {
  const denial = sedDenial(args);
  if (denial !== null) return verdict("unknown", "sed-script", denial);
  const files: string[] = [];
  let inPlace = false;
  let haveScriptFlag = false;
  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (endOfOptions || !a.startsWith("-") || a === "-") {
      files.push(a);
      continue;
    }
    if (a === "--") {
      endOfOptions = true;
      continue;
    }
    if (a === "--in-place" || a.startsWith("--in-place=")) inPlace = true;
    else if (a === "--expression") {
      haveScriptFlag = true;
      i++;
    } else if (a.startsWith("--expression=")) {
      haveScriptFlag = true;
    } else if (a.startsWith("--")) continue;
    else if (a.startsWith("-") && a.length > 1) {
      for (let c = 1; c < a.length; c++) {
        const f = a[c]!;
        if (f === "i") {
          inPlace = true;
          break;
        }
        if (f === "e") {
          haveScriptFlag = true;
          if (c === a.length - 1) i++;
          break;
        }
        if (f === "l") {
          if (c === a.length - 1) i++;
          break;
        }
      }
    }
  }
  if (!haveScriptFlag && files.length > 0) files.shift();
  return inPlace ? worse(verdict("write", "sed-in-place", "sed -i edits files"), writePaths(files, ctx, "sed -i")) : verdict("read", "read-allowlist:sed", "sed prints to stdout");
}

function awkVerdict(args: readonly string[]): Verdict {
  const denial = awkDenial(args);
  return denial !== null
    ? verdict("unknown", "awk-script", denial)
    : verdict("read", "read-allowlist:awk", "awk prints to stdout");
}

function findVerdict(args: readonly string[]): Verdict {
  const exec = args.find((a) => ["-exec", "-execdir", "-ok", "-okdir", "-delete"].includes(a));
  if (exec !== undefined) return verdict("destructive", "find-exec", `find ${exec} runs or deletes for every match`);
  const out = args.find((a) => /^-(fprint0?|fprintf|fls)$/.test(a));
  return out !== undefined
    ? verdict("destructive", "find-write", `find ${out} writes a file`)
    : verdict("read", "read-allowlist:find", "find only lists paths");
}

/** True when `target` is a safe ephemeral `/tmp` scratch file (never another session's scratch namespace). */
function isAllowedTmpScratchTarget(target: string, ctx: Ctx): boolean {
  if (!isTmpScratchPath(target)) return false;
  return !(ctx.roots.some(isSessionScratchRoot) && isReservedTmpNamespace(target));
}

/** True when `target` is a bare ephemeral `/tmp` file that rewrites into one of `ctx.roots`'s session scratch dirs. */
function isSessionScratchTmpTarget(target: string, ctx: Ctx): boolean {
  if (!isTmpScratchPath(target)) return false;
  return ctx.roots.some((r) => rewriteEphemeralTmpToSessionScratch(target, r) !== undefined);
}

function curlVerdict(name: "curl" | "wget", args: readonly string[], ctx: Ctx): Verdict {
  return classifyNetworkCommand(name, args, {
    inCommandSub: ctx.inCommandSub,
    allowNetworkRead: ctx.grants.allowNetworkRead !== false,
    writePaths: (paths, what) =>
      writePaths(paths.filter((p) => !isSessionScratchTmpTarget(p, ctx)), ctx, what),
  });
}

function simpleReadVerdict(name: string, args: readonly string[], ctx: Ctx): Verdict {
  const long = (re: RegExp): boolean => args.some((a) => re.test(a));
  if (name === "sort") {
    if (long(/^--compress-program/)) return verdict("destructive", "sort-compress-program", "sort --compress-program runs a program");
    return args.some((a) => /^-[A-Za-z]*o/.test(a) || a.startsWith("--output"))
      ? worse(verdict("write", "sort-output", "sort -o writes a file"), writePaths(pathArgs(args), ctx, "sort -o"))
      : verdict("read", "read-allowlist:sort", "sort prints to stdout");
  }
  if (name === "uniq") {
    return args.filter((a) => !a.startsWith("-")).length > 1
      ? verdict("unknown", "uniq-output-file", "uniq with two files writes the second")
      : verdict("read", "read-allowlist:uniq", "uniq prints to stdout");
  }
  if (name === "date") {
    return args.some((a) => a === "-s" || a.startsWith("--set"))
      ? verdict("destructive", "date-set", "date -s changes the system clock")
      : verdict("read", "read-allowlist:date", "date prints the time");
  }
  if (name === "base64") {
    return args.some((a) => /^-[A-Za-z]*o/.test(a) || a.startsWith("--output"))
      ? worse(verdict("write", "base64-output", "base64 -o writes a file"), writePaths(pathArgs(args), ctx, "base64 -o"))
      : verdict("read", "read-allowlist:base64", "base64 prints to stdout");
  }
  if (name === "sleep") {
    const secs = parseLiteralSleepSeconds(args);
    if (secs !== null && secs <= MAX_READ_ONLY_SLEEP_SECONDS) {
      return verdict("read", "read-allowlist:sleep", `sleep ${secs}s is a bounded read-only pause`);
    }
    if (isBoundSleepArgs(args, ctx.bindings)) {
      return verdict("read", "read-allowlist:sleep-bound-var", "sleep uses a lexically bound local variable");
    }
    return verdict("unknown", "sleep-unbounded", "sleep duration is non-literal or exceeds 10s");
  }
  return long(/^--(pre|hostname-bin)/)
    ? verdict("destructive", "rg-pre", "rg --pre runs a program on each file")
    : verdict("read", "read-allowlist:rg", "rg searches files");
}

function exitBuiltinVerdict(name: "exit" | "return", args: readonly string[], ctx: Ctx): Verdict {
  if (args.length === 0) {
    return verdict("read", `read-allowlist:${name}`, `${name} ends the current shell or function`);
  }
  if (args.length === 1) {
    const arg = args[0]!;
    if (/^\d+$/.test(arg)) {
      return verdict("read", `read-allowlist:${name}`, `${name} ${arg} exits with a literal status code`);
    }
    const m = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)(?::-(\d+))?\})$/.exec(arg);
    if (m !== null && ctx.bindings.bound.has((m[1] ?? m[2])!)) {
      return verdict("read", `read-allowlist:${name}`, `${name} exits with a lexically bound status code`);
    }
  }
  return verdict("unknown", `unlisted-program:${name}`, `${name} uses a non-literal or unbound status code`, true);
}

/** Wrapper programs (`xargs`, `timeout`, `env`, ...): the verdict of the command they run. */
function wrapperVerdict(name: string, words: readonly string[], ctx: Ctx): Verdict {
  if (name === "command" && (words[1] === "-v" || words[1] === "-V")) return verdict("read", "read-allowlist:command", "command -v looks up a program");
  let worst: Verdict | undefined;
  let sawKnown = false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (w.startsWith("-") || /^\d+(\.\d+)?[smhd]?$/.test(w) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w === "{}") continue;
    const inner = programName(w);
    if (inner !== undefined && isKnownProgram(inner)) {
      sawKnown = true;
      worst = worse(worst, classifyWords(words.slice(i), ctx));
    } else if (!sawKnown) {
      worst = worse(worst, verdict("unknown", "wrapped-unknown-command", `"${name}" runs "${w}", which is not a known program`));
    }
  }
  return worst ?? verdict("unknown", "wrapper-no-command", `"${name}" has no command the classifier can read`);
}

/** The program a command word names, or `undefined` when it is built by expansion or a path the classifier cannot trust. */
function programName(word: string): string | undefined {
  if (/[$`*?{}~]/.test(word) && word !== "{") return undefined;
  if (!word.includes("/")) return word;
  const base = word.split("/").pop()!;
  return DESTRUCTIVE_PROGRAMS.has(base) || /^\/(usr\/)?(local\/)?s?bin\/[^/]+$/.test(word) ? base : undefined;
}

/** Classify the words of one command (no redirects). */
function classifyWords(words: readonly string[], ctx: Ctx, pipedFromPrev = false): Verdict {
  const first = words[0]!;
  const name = programName(first);
  if (name === undefined) {
    return /[$`]/.test(first)
      ? verdict("destructive", "dynamic-command-word", `command word "${first}" is built by shell expansion`)
      : verdict("unknown", "dynamic-command-word", `command word "${first}" is a local script or unmodelled path`);
  }
  const args = words.slice(1);
  let result: Verdict;
  if (DESTRUCTIVE_PROGRAMS.has(name) || name.startsWith("mkfs")) {
    result = verdict("destructive", `destructive-program:${name}`, `${name} deletes, changes permissions, or runs with elevated rights`);
  } else if (SHELLS.has(name)) {
    result = pipedFromPrev
      ? verdict("destructive", `pipe-to-shell:${name}`, `piping into ${name} executes arbitrary piped commands`)
      : args.some((a) => /^-[A-Za-z]*c/.test(a))
        ? verdict("destructive", `shell-dash-c:${name}`, `${name} -c runs a command string the classifier cannot see`)
        : unlisted(name);
  } else if (RUNNER_PROGRAMS.has(name)) {
    result = wrapperVerdict(name, words, ctx);
  } else if (name === "git") {
    result = gitVerdict(args, ctx);
  } else if (name === "gh") {
    result = ghVerdict(args);
  } else if (name === "find") {
    result = findVerdict(args);
  } else if (name === "sed") {
    result = sedVerdict(args, ctx);
  } else if (name === "awk") {
    result = awkVerdict(args);
  } else if (name === "tee") {
    const files = pathArgs(args);
    result = files.length === 0 ? verdict("read", "read-allowlist:tee", "tee with no file only copies stdin") : writePaths(files, ctx, "tee");
  } else if (["sort", "uniq", "date", "rg", "base64", "sleep"].includes(name)) {
    result = simpleReadVerdict(name, args, ctx);
  } else if (name === "exit" || name === "return") {
    result = exitBuiltinVerdict(name, args, ctx);
  } else if (name === "curl" || name === "wget") {
    result = curlVerdict(name, args, ctx);
  } else if (name === "cd" || name === "pushd" || name === "popd") {
    const target = args.find((a) => !a.startsWith("-"));
    if (target === undefined || pathStatus(target, ctx) !== "in") ctx.cwdOutside = true;
    result = verdict("read", "read-allowlist:cd", "cd changes the shell's directory only");
  } else if (name === "rax") {
    const [sub, noun, verb] = args;
    const op = sub === "cortex" && noun !== undefined && verb !== undefined && !noun.startsWith("-") && !verb.startsWith("-") ? `${noun} ${verb}` : undefined;
    const effect = op === undefined ? undefined : ctx.grants.cortexOpEffects?.[op];
    result = effect === undefined
      ? verdict("unknown", "cortex-op-unknown", "rax operation has no declared effect", true)
      : verdict(effect, `cortex-op:${op}`, `rax cortex ${op} is declared ${effect}`);
  } else if (
    ctx.grants.allowInlineScriptRead !== false &&
    (name === "python" || name === "python3" || name === "node" || name === "bun") &&
    classifyInlineReadScript(name, args, ctx.roots, isTmpScratchPath)?.safe === true
  ) {
    result = verdict("read", `inline-script-read:${name}`, `${name} inline script is statically proven read-only`);
  } else if (PACKAGE_MANAGERS.has(name)) {
    const sub = args.find((a) => !a.startsWith("-"));
    result = sub !== undefined && PUBLISH_SUBCOMMANDS.has(sub)
      ? verdict("destructive", `publish:${name}`, `${name} ${sub} changes a public registry`)
      : unlisted(name);
  } else if (WRITE_PROGRAMS.has(name)) {
    const targets = pathArgs(args);
    result = writePaths(name === "mkdir" ? targets.filter((p) => !isTmpScratchPath(p)) : targets, ctx, name);
  } else if (READ_PROGRAMS.has(name)) {
    result = verdict("read", `read-allowlist:${name}`, `${name} only reads`);
  } else {
    result = unlisted(name);
  }
  const secret = result.effect === "read" || result.effect === "write" ? mentionsSecret([...words, ...words.map((w) => w.slice(w.indexOf("=") + 1))]) : undefined;
  return secret === undefined ? result : verdict("unknown", "secret-path", `the command names "${secret}", a path that holds secrets`);
}

/** Classify one segment (no `&&`, `||`, `;`, `|` or `&`). `undefined` for a bare block-closing keyword. */
function classifySegment(rawSeg: string, ctx: Ctx, pipedFromPrev = false): Verdict | undefined {
  let seg = rawSeg;
  const afterCase = stripCaseHeader(seg);
  if (afterCase !== null) {
    ctx.caseDepth++;
    if (afterCase === "") return undefined;
    seg = afterCase;
  }
  if (ctx.caseDepth > 0) {
    if (/^\s*esac(?:\s|$)/.test(seg)) {
      ctx.caseDepth = Math.max(0, ctx.caseDepth - 1);
      return undefined;
    }
    const afterArm = stripCaseArmPrefix(seg);
    if (afterArm !== null) {
      if (afterArm === "") return undefined;
      seg = afterArm;
    }
  }
  const scan = scanSegment(seg, ctx);
  if (scan.hazard !== undefined && scan.hazard.effect === "destructive") return scan.hazard;

  let redirect: Verdict | undefined;
  for (const t of scan.outTargets) {
    if (["/dev/null", "/dev/stdout", "/dev/stderr"].includes(t)) continue;
    const isTmpScratch = isAllowedTmpScratchTarget(t, ctx);
    redirect = worse(redirect, isTmpScratch ? verdict("write", "tmp-scratch-redirect", `output redirect writes scratch file "${t}" under /tmp`) : writePaths([t], ctx, "output redirect"));
  }
  const secret = mentionsSecret([...scan.inTargets, ...pathCandidateTokens(seg)]);
  if (secret !== undefined) redirect = worse(redirect, verdict("unknown", "secret-path", `the command names "${secret}", a path that holds secrets`));

  let words = shellWords(scan.stripped);
  const rawFirst = words[0];
  if (rawFirst === "for" || NEUTRAL_KEYWORDS.has(rawFirst ?? "")) {
    return redirect !== undefined ? worse(scan.hazard, redirect) : scan.hazard;
  }
  const initialWords = words;
  while (words.length > 0 && CONTROL_KEYWORDS.has(words[0]!)) words = words.slice(1);
  if (words.length === 0) {
    if (scan.hadSubshell) return redirect !== undefined ? worse(scan.hazard, redirect) : scan.hazard;
    if (redirect !== undefined) return worse(scan.hazard, redirect);
    if (initialWords.length > 0 && initialWords.every((w) => DELIMITER_KEYWORDS.has(w) || NEUTRAL_KEYWORDS.has(w))) {
      return scan.hazard;
    }
    return NEUTRAL_KEYWORDS.has(shellWords(seg)[0] ?? "") ? undefined : worse(scan.hazard, verdict("unknown", "empty-segment", "segment has no command"));
  }
  let program: Verdict;
  if (words[0] === "local") {
    const rest = words.slice(1).filter((w) => !w.startsWith("-"));
    const forbidden = rest
      .map((w) => (w.includes("=") ? w.slice(0, w.indexOf("=")) : w))
      .find((k) => !isAllowedShellEnvKey(k));
    program = forbidden !== undefined
      ? verdict("destructive", "forbidden-env", `assignment to forbidden environment variable "${forbidden}"`)
      : verdict("read", "local-assignment", "local variable assignment inherits RHS effect");
  } else {
    let leading = 0;
    while (leading < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[leading]!)) leading++;
    if (leading > 0) {
      const forbidden = words
        .slice(0, leading)
        .map((w) => w.slice(0, w.indexOf("=")))
        .find((k) => !isAllowedShellEnvKey(k));
      if (forbidden !== undefined) {
        program = verdict("destructive", "forbidden-env", `assignment to forbidden environment variable "${forbidden}"`);
      } else if (leading === words.length) {
        program = verdict("read", "local-assignment", "local variable assignment inherits RHS effect");
      } else {
        program = worse(
          verdict("unknown", "env-assignment", "a variable assignment before a command can change how it runs"),
          classifyWords(words.slice(leading), ctx, pipedFromPrev),
        );
      }
    } else {
      program = classifyWords(words, ctx, pipedFromPrev);
    }
  }
  if (program.liftable === true) {
    const { readSafeCommands, trustedCommands } = ctx.grants;
    if (readSafeCommands !== undefined && segmentMatchesCommandRules(seg, readSafeCommands)) {
      program = verdict("read", "trusted-read-command", "the command matches a read-safe rule the caller granted");
    } else if (trustedCommands !== undefined && segmentMatchesCommandRules(seg, trustedCommands)) {
      program = verdict("write", "trusted-command", "the command matches a trusted rule the caller granted");
    }
  }
  return worse(worse(scan.hazard, program), redirect ?? verdict("read", "none", ""));
}

function classifyShellCommandInternal(
  command: string,
  grants: ShellCommandEffectGrants,
  depth: number,
  inCommandSub: boolean,
  inheritedBindings?: LocalBindings,
): ShellCommandClassification {
  if (depth > MAX_NESTING_DEPTH) {
    return { effect: "destructive", reason: "command substitution or subshell nesting exceeds max depth 3", matchedRule: "nesting-depth-exceeded" };
  }
  const bindings = inheritedBindings ?? collectLocalBindings(command);
  const ctx: Ctx = { grants, roots: (grants.workspaceRoots ?? []).map((r) => posix.normalize(r)), depth, inCommandSub, bindings, cwdOutside: false, caseDepth: 0 };
  let worst: Verdict | undefined;
  const take = (v: Verdict | undefined, seg: string): void => {
    if (v !== undefined) worst = worse(worst, { ...v, segment: seg });
  };
  const normalized = command.replace(/\r\n/g, "\n");
  const heredoc = normalized.includes("\n") ? parseHeredoc(normalized) : null;
  if (heredoc !== null) {
    if (!heredoc.quoted) {
      if (heredocBodyExpansion(heredoc.body) !== null) {
        const hasCmdSub = /`|\$\(/.test(heredoc.body);
        take(
          hasCmdSub
            ? verdict("destructive", "command-substitution", "unquoted heredoc body runs command substitution")
            : verdict("unknown", "heredoc-expansion", "unquoted heredoc body performs shell expansion"),
          heredoc.head,
        );
      } else {
        take(verdict("unknown", "heredoc", "an unquoted here-document carries text the classifier does not parse"), heredoc.head);
      }
    } else {
      const headWithoutOp = heredoc.head.replace(/<<-?[ \t]*(?:'[A-Za-z_]\w*'|"[^"]*"|[A-Za-z_]\w*)/, "");
      for (const raw of splitCommandSegments(headWithoutOp.trim())) {
        if (raw === "") continue;
        const { parts, background } = splitBackground(raw);
        if (background) take(verdict("unknown", "background", "a background command outlives the call and cannot be observed"), raw);
        for (const part of parts) take(classifySegment(part, ctx), part);
      }
    }
    const decided: Verdict | undefined = worst;
    if (decided === undefined) return { effect: "unknown", reason: "the command has no segment to classify", matchedRule: "empty-command" };
    return { effect: decided.effect, reason: decided.reason, matchedSegment: decided.segment, matchedRule: decided.rule };
  }
  for (const line of splitLines(normalized)) {
    for (const seg of splitTopLevelSegments(line.trim())) {
      const { parts, background } = splitBackground(seg.text);
      if (background) take(verdict("unknown", "background", "a background command outlives the call and cannot be observed"), seg.text);
      for (let pi = 0; pi < parts.length; pi++) {
        take(classifySegment(parts[pi]!, ctx, pi === 0 && seg.pipedFromPrev), parts[pi]!);
      }
    }
  }
  const decided: Verdict | undefined = worst;
  if (decided === undefined) return { effect: "unknown", reason: "the command has no segment to classify", matchedRule: "empty-command" };
  return { effect: decided.effect, reason: decided.reason, matchedSegment: decided.segment, matchedRule: decided.rule };
}

/**
 * Classify a shell command line by what it could do. Pure and deterministic:
 * same command and grants, same answer, no model call.
 *
 * @param command - the full command line as the model wrote it
 * @param grants - workspace roots, trusted rules and `rax cortex` operation effects
 * @returns the worst effect across segments with the segment and rule that decided it
 *
 * @example
 * classifyShellCommand("git status && ls | wc -l").effect; // "read"
 * classifyShellCommand("mkdir -p out && cp a out/b").effect; // "write"
 * classifyShellCommand("find . -name '*.tmp' -exec rm {} +").effect; // "destructive"
 * classifyShellCommand("bun test").effect; // "unknown"
 */
export function classifyShellCommand(command: string, grants: ShellCommandEffectGrants = {}): ShellCommandClassification {
  return classifyShellCommandInternal(command, grants, 0, false);
}

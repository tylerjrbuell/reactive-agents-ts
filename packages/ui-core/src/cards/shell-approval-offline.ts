/**
 * Browser-safe offline compound shell decomposition, Safe Floor checks, and
 * runner-aware prefix extraction used by `suggestGrantOptionsForApproval` when
 * server-computed `suggestedGrants` are not provided on the wire.
 *
 * Pure and zero-dependency: runs identically in browsers and Node/Bun.
 */

/** Bare shell launchers/privilege wrappers that must NEVER be suggested as shell grants. */
const FORBIDDEN_LAUNCHERS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "env",
  "xargs",
  "sudo",
  "su",
  "doas",
  "eval",
  "exec",
  "command",
  "nohup",
]);

/** Bare general-purpose interpreters that must NEVER be granted as a single token. */
const BARE_INTERPRETERS: ReadonlySet<string> = new Set([
  "node",
  "bun",
  "deno",
  "python",
  "python3",
  "perl",
  "ruby",
  "php",
]);

/** Script runners whose `run`/`run-script`/`exec`/`dlx`/`x` subcommand requires a 3rd script token. */
const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(["bun", "npm", "pnpm", "yarn"]);
const THREE_TOKEN_SCRIPT_SUBCMDS: ReadonlySet<string> = new Set(["run", "run-script", "exec", "dlx", "x"]);

/** CLI tools that always require `<cli> <noun> <verb>` (3 tokens), never bare `<cli>` or `<cli> <noun>`. */
const THREE_TOKEN_CLIS: ReadonlySet<string> = new Set(["gh", "rax"]);

/** CLI tools that require a non-flag subcommand/package token (2 tokens), never bare 1 token. */
const TWO_TOKEN_RUNNERS: ReadonlySet<string> = new Set([
  "bunx",
  "npx",
  "cargo",
  "git",
  "uv",
  "go",
  "make",
  "docker",
  "kubectl",
]);

/** Shell control-flow keywords marking non-prefixable complex syntax. */
const CONTROL_KEYWORDS: ReadonlySet<string> = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "select",
  "function",
  "{",
  "}",
  "!",
]);

/** Read-only git subcommands that never require a trust grant in a compound chain. */
const READ_SAFE_GIT_SUBCMDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "describe",
  "blame",
  "shortlog",
  "grep",
  "reflog",
]);

/** Simple read-only utilities ignored when extracting pausing runners from a compound chain. */
const READ_SAFE_SIMPLE_CMDS: ReadonlySet<string> = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "echo",
  "printf",
  "true",
  "false",
  "which",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "stat",
  "file",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "date",
  "uname",
  "whoami",
  "id",
  "hostname",
  "df",
  "du",
  "ps",
  "tree",
  "jq",
  "bat",
  "fd",
  ":",
]);

const DESTRUCTIVE_SIMPLE_CMDS: ReadonlySet<string> = new Set([
  "mkfs",
  "shred",
  "wipefs",
  "fdisk",
  "parted",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "kill",
  "pkill",
  "killall",
]);

const FIND_MUTATING_FLAGS: ReadonlySet<string> = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprintf",
  "-fls",
]);

const INLINE_EVAL_FLAGS: ReadonlySet<string> = new Set(["-e", "-c", "--eval", "-p", "--print"]);
const SECRET_PATH_RE =
  /(?:^|[\s"'=:/\\])(?:\.env(?:\.(?!example\b|sample\b|template\b)[^\s"'`;&|<>]+|(?=$|[\s"'`;&|<>]))|\.ssh(?:[/\\]|$|[\s"'`;&|<>])|\.aws(?:[/\\]|$|[\s"'`;&|<>])|\.gnupg(?:[/\\]|$|[\s"'`;&|<>])|\.npmrc(?=$|[\s"'`;&|<>])|\.netrc(?=$|[\s"'`;&|<>])|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?(?=$|[\s"'`;&|<>])|\/etc\/(?:shadow|passwd|sudoers)(?=$|[\s"'`;&|<>])|credentials\.json(?=$|[\s"'`;&|<>])|\.cortex[/\\][^\s"'`;&|<>]*token)/i;

interface ShellTopSegment {
  readonly text: string;
  readonly pipedFromPrev: boolean;
}

const isEnvAssignment = (word: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);

const isSafeSubtoken = (tok: string | undefined): tok is string =>
  tok !== undefined &&
  tok.length > 0 &&
  !tok.startsWith("-") &&
  !tok.includes("/") &&
  !tok.includes("\\") &&
  !tok.includes(".") &&
  !/[\s;&|`><$*()]/.test(tok) &&
  !FORBIDDEN_LAUNCHERS.has(tok.toLowerCase());

const isSafePkgToken = (tok: string | undefined): tok is string =>
  tok !== undefined &&
  tok.length > 0 &&
  !tok.startsWith("-") &&
  !tok.startsWith(".") &&
  !tok.startsWith("/") &&
  !tok.includes("\\") &&
  !/[\s;&|`><$*()]/.test(tok) &&
  !FORBIDDEN_LAUNCHERS.has(tok.toLowerCase());

const baseProgramName = (raw: string): string =>
  (raw.replace(/\\/g, "/").split("/").pop() ?? "").toLowerCase().replace(/\.exe$/, "");

function isRedirectAmpersand(cmd: string, idx: number): boolean {
  const prev = cmd[idx - 1];
  const next = cmd[idx + 1];
  return prev === ">" || prev === "<" || next === ">";
}

function hasUnquotedHeredoc(cmd: string): boolean {
  const firstLine = cmd.split(/\r?\n/, 1)[0] ?? "";
  let q: "'" | '"' | null = null;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i]!;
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
    if (ch === "<" && firstLine[i + 1] === "<" && firstLine[i + 2] !== "<") return true;
  }
  return false;
}

/** Quote-aware split of a compound shell command into top-level segments (`&&`, `||`, `;`, `|`, newlines). */
function splitShellTopLevelSegments(command: string): readonly ShellTopSegment[] {
  const normalized = command.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  if (normalized.includes("\n") && hasUnquotedHeredoc(normalized)) {
    return [{ text: normalized, pipedFromPrev: false }];
  }

  const out: ShellTopSegment[] = [];
  let start = 0;
  let pipedFromPrev = false;
  let q: "'" | '"' | null = null;
  let parenDepth = 0;

  const push = (end: number, nextPiped: boolean): void => {
    const slice = normalized.slice(start, end).trim();
    if (slice.length > 0) out.push({ text: slice, pipedFromPrev });
    pipedFromPrev = nextPiped;
  };

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (ch === "\\") {
      i++;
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
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (parenDepth > 0) continue;

    if (ch === "\n" || ch === ";") {
      push(i, false);
      start = i + 1;
      continue;
    }
    if (ch === "&" && normalized[i + 1] === "&") {
      push(i, false);
      i++;
      start = i + 1;
      continue;
    }
    if (ch === "|" && normalized[i + 1] === "|") {
      push(i, false);
      i++;
      start = i + 1;
      continue;
    }
    if (ch === "|" && normalized[i + 1] !== "|") {
      push(i, true);
      start = i + 1;
    }
  }
  push(normalized.length, false);
  return out;
}

/** Quote-aware tokenization of one shell segment into argv words. */
function tokenizeShellSegment(segment: string): readonly string[] {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let q: "'" | '"' | null = null;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (q === "'") {
      if (ch === "'") q = null;
      else cur += ch;
      continue;
    }
    if (q === '"') {
      if (ch === "\\") {
        const next = segment[i + 1];
        if (next !== undefined) {
          cur += next;
          i++;
        }
      } else if (ch === '"') {
        q = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "\\") {
      const next = segment[i + 1];
      if (next !== undefined) {
        cur += next;
        inWord = true;
        i++;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      inWord = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inWord) {
        words.push(cur);
        cur = "";
        inWord = false;
      }
      continue;
    }
    cur += ch;
    inWord = true;
  }
  if (inWord) words.push(cur);
  return words;
}

/** Detect complex shell constructs and blank simple I/O redirections for clean argv extraction. */
function scanRedirectsOrComplex(segment: string): {
  readonly complex: boolean;
  readonly hasOutputRedirect: boolean;
  readonly stripped: string;
} {
  const chars = segment.split("");
  let q: "'" | '"' | null = null;
  let hasOutputRedirect = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "`") return { complex: true, hasOutputRedirect, stripped: "" };
    if (ch === "$" && segment[i + 1] === "(") return { complex: true, hasOutputRedirect, stripped: "" };
    if (q === '"') {
      if (ch === '"') q = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      continue;
    }
    if ((ch === "<" || ch === ">") && segment[i + 1] === "(") {
      return { complex: true, hasOutputRedirect, stripped: "" };
    }
    if (ch === "(" || ch === ")") return { complex: true, hasOutputRedirect, stripped: "" };
    if (ch === "<" && segment[i + 1] === "<") return { complex: true, hasOutputRedirect, stripped: "" };
    if (ch === "&" && !isRedirectAmpersand(segment, i)) {
      return { complex: true, hasOutputRedirect, stripped: "" };
    }
    if (ch !== ">" && ch !== "<") continue;
    if (ch === ">") hasOutputRedirect = true;

    let start = i;
    if (ch === ">" && segment[i - 1] === "&") start = i - 1;
    else {
      let d = i;
      while (d > 0 && /\d/.test(segment[d - 1]!)) d--;
      if (d < i && (d === 0 || /[\s;&|(]/.test(segment[d - 1]!))) start = d;
    }
    let end = i + 1;
    const next = segment[end];
    if (ch === ">" && (next === ">" || next === "|")) end++;
    else if (next === "&") {
      const dup = /^(\d+|-)/.exec(segment.slice(end + 1));
      if (dup !== null) {
        const stop = end + 1 + dup[0].length;
        for (let k = start; k < stop; k++) chars[k] = " ";
        i = stop - 1;
        continue;
      }
      end++;
    } else if (ch === "<" && next === ">") end++;

    let w = end;
    while (segment[w] === " " || segment[w] === "\t") w++;
    let we = w;
    let tq: "'" | '"' | null = null;
    while (we < segment.length) {
      const c = segment[we]!;
      if (tq !== null) {
        if (c === tq) tq = null;
        else if (tq === '"' && c === "\\") we++;
      } else if (c === "\\") we++;
      else if (c === "'" || c === '"') tq = c;
      else if (/[\s<>&|;()]/.test(c)) break;
      we++;
    }
    for (let k = start; k < Math.min(we, chars.length); k++) chars[k] = " ";
    i = we - 1;
  }
  return { complex: false, hasOutputRedirect, stripped: chars.join("") };
}

function segmentInvokesForbiddenLauncher(segment: string): boolean {
  const words = tokenizeShellSegment(segment);
  let i = 0;
  while (i < words.length && (CONTROL_KEYWORDS.has(words[i]!) || isEnvAssignment(words[i]!))) i++;
  const first = words[i];
  if (first === undefined) return false;
  return FORBIDDEN_LAUNCHERS.has(baseProgramName(first));
}

function segmentHasInlineEval(words: readonly string[]): boolean {
  const base0 = words[0] ? baseProgramName(words[0]) : "";
  const isShellOrInterp = FORBIDDEN_LAUNCHERS.has(base0) || BARE_INTERPRETERS.has(base0);
  for (let i = 1; i < words.length; i++) {
    const lower = words[i]!.toLowerCase();
    if (INLINE_EVAL_FLAGS.has(lower) || lower.startsWith("--eval=") || lower.startsWith("--print=")) {
      return true;
    }
    if (isShellOrInterp && /^-[a-z]*[ce][a-z]*$/.test(lower)) {
      return true;
    }
  }
  return false;
}

function segmentHitsSafeFloor(seg: ShellTopSegment): boolean {
  if (SECRET_PATH_RE.test(seg.text)) return true;
  if (/:\(\)\s*\{/.test(seg.text)) return true;
  if (/>\s*\/(?:dev\/(?:sd|nvme|disk)|etc\/)/i.test(seg.text)) return true;

  const words = tokenizeShellSegment(seg.text);
  if (words.length === 0) return false;
  if (segmentHasInlineEval(words)) return true;

  let i = 0;
  while (i < words.length && (CONTROL_KEYWORDS.has(words[i]!) || isEnvAssignment(words[i]!))) i++;
  const first = words[i];
  if (!first) return false;
  const base0 = baseProgramName(first);
  const rest = words.slice(i + 1);

  if (seg.pipedFromPrev && (FORBIDDEN_LAUNCHERS.has(base0) || BARE_INTERPRETERS.has(base0))) {
    return true;
  }
  if (DESTRUCTIVE_SIMPLE_CMDS.has(base0) || base0.startsWith("mkfs.")) return true;
  if (base0 === "sudo" || base0 === "su" || base0 === "doas") return true;
  if (base0 === "dd" && rest.some((w) => w.startsWith("of="))) return true;
  if (base0 === "rm") {
    const hasRecursiveOrForce = rest.some(
      (w) =>
        w === "--recursive" ||
        w === "--force" ||
        (/^-[a-zA-Z]+$/.test(w) && (w.includes("r") || w.includes("R") || w.includes("f"))),
    );
    const hasRootTarget = rest.some((w) => w === "/" || w === "/*" || w === "~" || w === "~/*");
    if (hasRecursiveOrForce || hasRootTarget) return true;
  }
  if (
    (base0 === "chmod" && rest.some((w) => w === "777" || w === "0777" || w === "-R" || w === "--recursive")) ||
    (base0 === "chown" && rest.some((w) => w === "-R" || w === "--recursive"))
  ) {
    return true;
  }
  if (base0 === "git") {
    const sub = rest[0]?.toLowerCase();
    if (sub === "push" && rest.some((w) => w === "-f" || w === "--force" || w === "--force-with-lease")) {
      return true;
    }
    if (sub === "reset" && rest.some((w) => w === "--hard")) return true;
    if (sub === "clean" && rest.some((w) => /^-[a-zA-Z]*f/.test(w) || w === "--force")) return true;
    if (sub === "branch" && rest.some((w) => w === "-D")) return true;
  }
  if (SCRIPT_RUNNERS.has(base0) || base0 === "cargo") {
    if (rest[0]?.toLowerCase() === "publish") return true;
  }
  return false;
}

function isReadSafeShellSegment(segment: string): boolean {
  const scan = scanRedirectsOrComplex(segment);
  if (scan.complex || scan.hasOutputRedirect) return false;
  const words = tokenizeShellSegment(scan.stripped);
  if (words.length === 0) return false;
  const first = words[0]!;
  if (CONTROL_KEYWORDS.has(first) || isEnvAssignment(first)) return false;
  const base0 = baseProgramName(first);

  if (base0 === "git") {
    const sub = words[1]?.toLowerCase();
    if (!sub) return false;
    if (READ_SAFE_GIT_SUBCMDS.has(sub)) return true;
    if (sub === "branch") {
      return !words.slice(2).some((w) =>
        w === "-d" || w === "-D" || w === "-m" || w === "-M" || w === "-c" || w === "-C" ||
        w === "--delete" || w === "--move" || w === "--copy",
      );
    }
    if (sub === "tag") {
      return words.slice(2).every((w) => w === "-l" || w === "--list" || w.startsWith("--sort"));
    }
    return false;
  }
  if (base0 === "find") {
    return !words.slice(1).some((w) => FIND_MUTATING_FLAGS.has(w.toLowerCase()));
  }
  if (base0 === "sed") {
    return !words.slice(1).some((w) => w === "-i" || w.startsWith("-i") || w === "--in-place" || w.startsWith("--in-place="));
  }
  if (base0 === "awk") {
    return !words.slice(1).some((w) => /\bsystem\s*\(/.test(w));
  }
  return READ_SAFE_SIMPLE_CMDS.has(base0);
}

type SegmentPrefixResult =
  | { readonly kind: "prefix"; readonly prefix: string }
  | { readonly kind: "complex" }
  | { readonly kind: "ungrantable" };

function extractSegmentPrefix(segment: string): SegmentPrefixResult {
  const scan = scanRedirectsOrComplex(segment);
  if (scan.complex) return { kind: "complex" };
  const words = tokenizeShellSegment(scan.stripped);
  if (words.length === 0) return { kind: "ungrantable" };

  const rawFirst = words[0]!;
  if (CONTROL_KEYWORDS.has(rawFirst) || isEnvAssignment(rawFirst)) return { kind: "complex" };
  if (segmentHasInlineEval(words)) return { kind: "ungrantable" };

  const prog0 = rawFirst.replace(/\\/g, "/").split("/").pop() ?? "";
  const base0 = prog0.toLowerCase().replace(/\.exe$/, "");
  if (base0.length === 0 || /[\s;&|`><$*()]/.test(prog0)) return { kind: "ungrantable" };
  if (FORBIDDEN_LAUNCHERS.has(base0)) return { kind: "ungrantable" };

  if (THREE_TOKEN_CLIS.has(base0)) {
    return isSafeSubtoken(words[1]) && isSafeSubtoken(words[2])
      ? { kind: "prefix", prefix: `${prog0} ${words[1]} ${words[2]}` }
      : { kind: "ungrantable" };
  }
  if (SCRIPT_RUNNERS.has(base0)) {
    const sub = words[1];
    if (!isSafeSubtoken(sub)) return { kind: "ungrantable" };
    if (THREE_TOKEN_SCRIPT_SUBCMDS.has(sub)) {
      const third = words[2];
      const ok = sub === "x" || sub === "exec" || sub === "dlx" ? isSafePkgToken(third) : isSafeSubtoken(third);
      return ok ? { kind: "prefix", prefix: `${prog0} ${sub} ${third}` } : { kind: "ungrantable" };
    }
    return { kind: "prefix", prefix: `${prog0} ${sub}` };
  }
  if (base0 === "bunx" || base0 === "npx") {
    return isSafePkgToken(words[1]) ? { kind: "prefix", prefix: `${prog0} ${words[1]}` } : { kind: "ungrantable" };
  }
  if (TWO_TOKEN_RUNNERS.has(base0) || BARE_INTERPRETERS.has(base0)) {
    return isSafeSubtoken(words[1]) ? { kind: "prefix", prefix: `${prog0} ${words[1]}` } : { kind: "ungrantable" };
  }
  return {
    kind: "prefix",
    prefix: isSafeSubtoken(words[1]) ? `${prog0} ${words[1]}` : prog0,
  };
}

/** Result of offline compound-shell analysis for UI grant suggestions. */
export interface OfflineShellAnalysis {
  readonly safeFloorHit: boolean;
  readonly prefixes: readonly string[];
  readonly hasComplex: boolean;
  readonly hasUngrantable: boolean;
  readonly trimmedCommand: string;
}

/**
 * Analyze a shell-execute argument payload offline: enforce Safe Floor across every segment,
 * ignore already-read-safe segments, and extract deduplicated runner-aware argv prefixes.
 */
export function analyzeShellCommandOffline(args: unknown): OfflineShellAnalysis | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const raw = (args as Record<string, unknown>).command ?? (args as Record<string, unknown>).cmd;
  if (typeof raw !== "string") return undefined;
  const trimmedCommand = raw.trim();
  if (!trimmedCommand) return undefined;

  if (SECRET_PATH_RE.test(trimmedCommand)) {
    return { safeFloorHit: true, prefixes: [], hasComplex: false, hasUngrantable: true, trimmedCommand };
  }
  const segments = splitShellTopLevelSegments(trimmedCommand);
  if (segments.length === 0) return undefined;

  for (const seg of segments) {
    if (segmentHitsSafeFloor(seg)) {
      return { safeFloorHit: true, prefixes: [], hasComplex: false, hasUngrantable: true, trimmedCommand };
    }
  }

  const pausing = segments.filter((seg) => !isReadSafeShellSegment(seg.text));
  if (pausing.length === 0) {
    return { safeFloorHit: false, prefixes: [], hasComplex: false, hasUngrantable: false, trimmedCommand };
  }

  const prefixes: string[] = [];
  const seen = new Set<string>();
  let hasComplex = false;
  let hasUngrantable = false;

  for (const seg of pausing) {
    if (segmentInvokesForbiddenLauncher(seg.text)) {
      return { safeFloorHit: true, prefixes: [], hasComplex: false, hasUngrantable: true, trimmedCommand };
    }
    const extracted = extractSegmentPrefix(seg.text);
    if (extracted.kind === "prefix") {
      if (!seen.has(extracted.prefix)) {
        seen.add(extracted.prefix);
        prefixes.push(extracted.prefix);
      }
    } else if (extracted.kind === "complex") {
      hasComplex = true;
    } else {
      hasUngrantable = true;
    }
  }

  if (hasComplex && segments.some((s) => segmentInvokesForbiddenLauncher(s.text))) {
    return { safeFloorHit: true, prefixes: [], hasComplex: false, hasUngrantable: true, trimmedCommand };
  }

  return { safeFloorHit: false, prefixes, hasComplex, hasUngrantable, trimmedCommand };
}

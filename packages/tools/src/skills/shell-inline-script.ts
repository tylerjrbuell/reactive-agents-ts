/**
 * Fail-closed static classifier and file-path extractor for read-only inline
 * scripts (`python3 -c`, `python -c`, `node -e`, `bun -e`).
 *
 * Pure leaf module: no I/O, no Effect, no plain `interface` declarations.
 * Anything that cannot be statically proven to be pure local read-only data
 * parsing/aggregation fails closed (returns `safe: false`, so the caller keeps
 * the command `"unknown"`).
 */
import { posix } from "node:path";

import { isReservedTmpNamespace, isSessionScratchRoot } from "./path-policy.js";

/** Language family of a recognised inline script invocation. */
export type InlineScriptKind = "python" | "js";

/** Parsed inline script command (`python3 -c <code>`, `node -e <code>`, etc.). */
export type InlineScriptExtraction = {
  readonly kind: InlineScriptKind;
  readonly program: string;
  readonly code: string;
  readonly scriptArgs: readonly string[];
};

/** Result of fail-closed read-only inline script inspection. */
export type InlineScriptVerdict =
  | { readonly safe: true; readonly kind: InlineScriptKind; readonly paths: readonly string[] }
  | { readonly safe: false; readonly reason: string };

const PYTHON_PROGRAMS: ReadonlySet<string> = new Set(["python", "python3"]);
const JS_PROGRAMS: ReadonlySet<string> = new Set(["node", "bun"]);

const SAFE_PYTHON_MODULES: ReadonlySet<string> = new Set([
  "json", "csv", "re", "math", "statistics", "collections", "datetime", "sys",
  "itertools", "functools", "operator", "decimal", "fractions", "string",
  "textwrap", "hashlib", "base64", "html", "xml", "yaml", "tomllib",
  "bisect", "heapq", "copy", "pprint", "typing", "dataclasses", "enum", "time", "io",
]);

const SAFE_JS_MODULES: ReadonlySet<string> = new Set([
  "fs", "node:fs", "path", "node:path", "crypto", "node:crypto", "util", "node:util",
]);

const SECRET_LITERAL_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.(ssh|aws|gnupg|kube|docker|azure|git)(\/|$)/,
  /(^|\/)\.config\/(gh|gws)(\/|$)/,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/,
  /(^|\/)\.(netrc|npmrc|pgpass|git-credentials|pypirc|bash_history|zsh_history)$/,
  /(^|\/)\.env(\.[\w.-]+)?$/,
  /^\/etc\/(shadow|gshadow|sudoers|ssh)/,
  /^\/proc\/[^/]*\/(environ|mem)$/,
  /(^|\/)(credentials|secrets?)\.(json|ya?ml|toml)$/,
];

const SYSTEM_ABS_PREFIXES: readonly string[] = [
  "/etc/", "/home/", "/proc/", "/sys/", "/root/", "/var/", "/usr/", "/boot/",
];

/** Denylist applied to both Python and JS inline scripts. */
const COMMON_FORBIDDEN_PATTERNS: readonly { readonly re: RegExp; readonly label: string }[] = [
  { re: /`/, label: "backticks/shell-escape" },
  { re: /\x00/, label: "null-byte" },
  // Process execution / dynamic code
  { re: /\bsubprocess\b/, label: "subprocess" },
  { re: /\bchild_process\b/, label: "child_process" },
  { re: /\bDeno\s*\.\s*Command\b/, label: "Deno.Command" },
  { re: /\b(?:eval|exec|compile|__import__|breakpoint)\s*\(/, label: "dynamic-eval" },
  { re: /\b(?:importlib|ctypes|pty|commands)\b/, label: "dynamic-import-or-ffi" },
  { re: /\bFunction\s*\(/, label: "Function-constructor" },
  // Network
  { re: /\b(?:socket|urllib|urllib2|urllib3|requests|httpx|aiohttp|ftplib|smtplib|poplib|imaplib|telnetlib|xmlrpc|grpc|dgram|WebSocket|websocket)\b/, label: "network-module" },
  { re: /\bhttps?\s*(?:\.|\/|:\/\/)/i, label: "http-network" },
  { re: /\bfetch\s*\(/, label: "fetch" },
  { re: /\bnet\s*\./, label: "net-module" },
  // Secrets / environment
  { re: /\bos\s*\.\s*(?:environ|getenv|getenvb)\b/, label: "os-env" },
  { re: /\bprocess\s*\.\s*env\b/, label: "process-env" },
  { re: /\bBun\s*\.\s*env\b/, label: "Bun-env" },
  { re: /\bDeno\s*\.\s*env\b/, label: "Deno-env" },
  { re: /\bimport\s*\.\s*meta\s*\.\s*env\b/, label: "import-meta-env" },
];

const PYTHON_FORBIDDEN_PATTERNS: readonly { readonly re: RegExp; readonly label: string }[] = [
  { re: /\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*|fork\w*|kill\w*|startfile|remove|unlink|rmdir|removedirs|rename|renames|replace|mkdir|makedirs|chmod|chown|lchown|symlink|link|mknod|mkfifo|truncate|utime|putenv|unsetenv|chdir)\b/, label: "os-call" },
  { re: /\b(?:shutil|pathlib|tempfile|sqlite3|dbm|shelve|pickle|marshal|webbrowser|http)\b/, label: "unsafe-python-module" },
  { re: /\b(?:getattr|setattr|delattr|globals|locals|vars)\s*\(/, label: "python-reflection" },
  { re: /\b(?:__builtins__|__subclasses__|__globals__|__code__|__loader__|__spec__)\b/, label: "python-dunder-escape" },
  { re: /\.\s*(?:unlink|rmdir|mkdir|rename|replace|chmod|lchmod|symlink_to|hardlink_to|touch|write_text|write_bytes)\s*\(/, label: "fs-mutation-method" },
  { re: /\bio\s*\.\s*(?:FileIO|open)\s*\(/, label: "io-file-open" },
];

const JS_FORBIDDEN_PATTERNS: readonly { readonly re: RegExp; readonly label: string }[] = [
  { re: /\bBun\s*\.\s*(?:spawn\w*|write|serve|listen|connect|udpSocket)\b/, label: "Bun-unsafe" },
  { re: /\.\s*writer\s*\(/, label: "Bun-file-writer" },
  { re: /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync|mkdir|mkdirSync|chmod|chmodSync|chown|chownSync|symlink|symlinkSync|link|linkSync|rename|renameSync|copyFile|copyFileSync|cpSync|truncate|truncateSync|createWriteStream|writeSync|openSync|mkdtemp|mkdtempSync|utimes|utimesSync|lutimes|fsPromises)\b/, label: "fs-write-delete" },
  { re: /\bfs\s*\.\s*(?:write|open|cp)\s*\(/, label: "fs-write-call" },
  { re: /\bprocess\s*\.\s*(?:binding|dlopen|kill|chdir|umask)\b/, label: "process-unsafe" },
  { re: /\b(?:worker_threads|createRequire|vm)\b/, label: "js-runtime-escape" },
  { re: /\bimport\s*\(/, label: "dynamic-import" },
  { re: /\b(?:globalThis|global|process|fs|os)\s*\[/, label: "computed-global-access" },
];

/**
 * Extract an inline script invocation from `(program, args)`.
 * Returns `null` for non-inline runs (e.g. `python3 script.py`, `node app.js`,
 * `bun test`, `python3 -m http.server`, `node -r preload.js -e '...'`).
 */
export function extractInlineScript(
  program: string,
  args: readonly string[],
): InlineScriptExtraction | null {
  if (PYTHON_PROGRAMS.has(program)) {
    let i = 0;
    while (i < args.length && args[i] === "-u") i++;
    const flag = args[i];
    if (flag === undefined) return null;
    if (flag === "-c") {
      const code = args[i + 1];
      if (code === undefined || code.trim() === "") return null;
      return { kind: "python", program, code, scriptArgs: args.slice(i + 2) };
    }
    if (flag.startsWith("-c") && flag.length > 2) {
      const code = flag.slice(2);
      if (code.trim() === "") return null;
      return { kind: "python", program, code, scriptArgs: args.slice(i + 1) };
    }
    return null;
  }

  if (JS_PROGRAMS.has(program)) {
    const flag = args[0];
    if (flag === undefined) return null;
    let code: string | undefined;
    let restStart = 2;
    if (flag === "-e" || flag === "--eval" || flag === "-p" || flag === "--print") {
      code = args[1];
    } else if (flag.startsWith("--eval=")) {
      code = flag.slice("--eval=".length);
      restStart = 1;
    } else if (flag.startsWith("--print=")) {
      code = flag.slice("--print=".length);
      restStart = 1;
    } else {
      return null;
    }
    if (code === undefined || code.trim() === "") return null;
    const rest = args.slice(restStart);
    const scriptArgs = rest[0] === "--" ? rest.slice(1) : rest;
    if (scriptArgs.some((a) => a.startsWith("-"))) return null;
    return { kind: "js", program, code, scriptArgs };
  }

  return null;
}

/** Find the closing `)` matching an opening `(` at `openIdx`, respecting quotes/escapes. */
function findMatchingParen(code: string, openIdx: number): number {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = openIdx; i < code.length; i++) {
    const ch = code[i]!;
    if (quote !== null) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split a call argument list on top-level commas (outside quotes and nested parens/brackets). */
function splitTopLevelArgs(argList: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < argList.length; i++) {
    const ch = argList[i]!;
    if (quote !== null) {
      cur += ch;
      if (ch === "\\" && i + 1 < argList.length) {
        cur += argList[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      cur += ch;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== "") parts.push(cur.trim());
  return parts;
}

/** Parse a single- or double-quoted string literal (optional Python `r` prefix), or `null`. */
function parseStringLiteral(expr: string, allowRawPrefix: boolean): string | null {
  const trimmed = expr.trim();
  const s = allowRawPrefix && /^[rR]['"]/.test(trimmed) ? trimmed.slice(1) : trimmed;
  if (s.length < 2) return null;
  const q = s[0];
  if (q !== "'" && q !== '"') return null;
  if (s[s.length - 1] !== q) return null;
  let out = "";
  for (let i = 1; i < s.length - 1; i++) {
    const ch = s[i]!;
    if (ch === "\\") {
      if (i + 1 >= s.length - 1) return null;
      out += s[++i]!;
      continue;
    }
    if (ch === q) return null;
    out += ch;
  }
  return out;
}

/** Collect all single- and double-quoted string literals inside `code`. */
function collectStringLiterals(code: string): string[] {
  const lits: string[] = [];
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (ch !== "'" && ch !== '"') continue;
    const q = ch;
    let val = "";
    let closed = false;
    for (let j = i + 1; j < code.length; j++) {
      const c = code[j]!;
      if (c === "\\") {
        if (j + 1 < code.length) val += code[++j]!;
        continue;
      }
      if (c === q) {
        closed = true;
        i = j;
        break;
      }
      val += c;
    }
    if (closed) lits.push(val);
  }
  return lits;
}

/** Validate Python `import` / `from ... import` statements against `SAFE_PYTHON_MODULES`. */
function validatePythonImports(code: string): string | null {
  const fromRe = /\bfrom\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b/g;
  for (const m of code.matchAll(fromRe)) {
    const top = m[1]!.split(".")[0]!;
    if (!SAFE_PYTHON_MODULES.has(top)) return `python import "${m[1]!}" is not on the read-only allowlist`;
  }
  const importRe = /(?:^|[;\n])\s*import\s+([^\n;#]+)/g;
  for (const m of code.matchAll(importRe)) {
    const clause = m[1]!;
    for (const part of clause.split(",")) {
      const mod = part.trim().split(/\s+/)[0]?.split(".")[0];
      if (!mod || !SAFE_PYTHON_MODULES.has(mod)) {
        return `python import "${part.trim()}" is not on the read-only allowlist`;
      }
    }
  }
  return null;
}

/** Validate JS `require(...)` and `import ... from ...` against `SAFE_JS_MODULES`. */
function validateJsImports(code: string): string | null {
  const reqRe = /\brequire\s*\(/g;
  for (const m of code.matchAll(reqRe)) {
    const openIdx = m.index! + m[0].length - 1;
    const closeIdx = findMatchingParen(code, openIdx);
    if (closeIdx === -1) return "unbalanced require(...)";
    const lit = parseStringLiteral(code.slice(openIdx + 1, closeIdx), false);
    if (lit === null || !SAFE_JS_MODULES.has(lit)) {
      return `js require(${code.slice(openIdx + 1, closeIdx).trim()}) is not on the read-only allowlist`;
    }
  }
  const esmRe = /\bimport\s+(?:[\s\S]*?\s+from\s+)?(['"])([^'"]+)\1/g;
  for (const m of code.matchAll(esmRe)) {
    const mod = m[2]!;
    if (!SAFE_JS_MODULES.has(mod)) return `js import "${mod}" is not on the read-only allowlist`;
  }
  return null;
}

/**
 * Inspect every file-open / file-read call inside `code`, returning either the
 * list of static file paths accessed or a fail-closed refusal reason.
 */
function inspectFileAccessCalls(
  kind: InlineScriptKind,
  code: string,
): { readonly ok: true; readonly paths: readonly string[] } | { readonly ok: false; readonly reason: string } {
  const paths: string[] = [];
  if (kind === "python") {
    const openRe = /\bopen\s*\(/g;
    for (const m of code.matchAll(openRe)) {
      const openIdx = m.index! + m[0].length - 1;
      const closeIdx = findMatchingParen(code, openIdx);
      if (closeIdx === -1) return { ok: false, reason: "unbalanced open(...)" };
      const args = splitTopLevelArgs(code.slice(openIdx + 1, closeIdx));
      if (args.length === 0) return { ok: false, reason: "empty open(...)" };
      const firstPath = parseStringLiteral(args[0]!, true);
      if (firstPath === null) {
        return { ok: false, reason: "open(...) path must be a static string literal" };
      }
      // Reject any `mode=` keyword or any non-read second positional argument.
      for (let i = 1; i < args.length; i++) {
        const arg = args[i]!;
        if (/^mode\s*=/.test(arg)) {
          return { ok: false, reason: "open(..., mode=...) is rejected in read-only inline scripts" };
        }
        if (i === 1 && !arg.includes("=")) {
          const modeLit = parseStringLiteral(arg, false);
          if (modeLit === null || !/^(?:r|rb|rt)$/.test(modeLit)) {
            return { ok: false, reason: `open(...) mode ${arg} is not provably read-only` };
          }
        }
      }
      paths.push(firstPath);
    }
    return { ok: true, paths };
  }

  const jsReadRe = /\b(?:readFileSync|readFile|statSync|existsSync|readdirSync|Bun\s*\.\s*file)\s*\(/g;
  for (const m of code.matchAll(jsReadRe)) {
    const openIdx = m.index! + m[0].length - 1;
    const closeIdx = findMatchingParen(code, openIdx);
    if (closeIdx === -1) return { ok: false, reason: "unbalanced file read call" };
    const args = splitTopLevelArgs(code.slice(openIdx + 1, closeIdx));
    if (args.length === 0) return { ok: false, reason: "empty file read call" };
    const first = args[0]!.trim();
    // Allow fd 0 (`readFileSync(0, 'utf8')`) for stdin.
    if (first === "0") continue;
    const firstPath = parseStringLiteral(first, false);
    if (firstPath === null) {
      return { ok: false, reason: "file read path must be a static string literal" };
    }
    paths.push(firstPath);
  }
  return { ok: true, paths };
}

/**
 * Pure path check for inline scripts (used by `classifyShellCommand`).
 * Rejects traversal (`..`), home (`~`), secret paths, cross-session `/tmp`,
 * and absolute paths outside `workspaceRoots` / safe ephemeral `/tmp` scratch.
 */
function isSafeInlinePath(
  rawPath: string,
  workspaceRoots: readonly string[],
  isTmpScratch: (p: string) => boolean,
): boolean {
  if (rawPath === "" || rawPath.includes("\0") || /[$`]/.test(rawPath)) return false;
  if (rawPath === "/dev/stdin") return true;
  if (rawPath === "~" || rawPath.startsWith("~/")) return false;
  if (rawPath.includes("..")) return false;
  const normal = posix.normalize(rawPath);
  if (normal === ".." || normal.startsWith("../")) return false;
  if (SECRET_LITERAL_PATTERNS.some((re) => re.test(rawPath) || re.test(normal))) return false;
  if (rawPath.startsWith("/")) {
    const inWorkspace = workspaceRoots.some(
      (r) => normal === r || normal.startsWith(r.endsWith("/") ? r : `${r}/`),
    );
    if (inWorkspace) return true;
    if (isReservedTmpNamespace(rawPath)) return false;
    if (isTmpScratch(rawPath)) {
      return !workspaceRoots.some(isSessionScratchRoot) || !isReservedTmpNamespace(rawPath);
    }
    return false;
  }
  return true;
}

/** Check if any string literal in `code` looks like an out-of-sandbox or secret path. */
function findUnsafeLiteralPath(code: string, workspaceRoots: readonly string[]): string | null {
  for (const lit of collectStringLiterals(code)) {
    if (lit === "/dev/stdin" || lit === "/dev/null") continue;
    if (lit === "~" || lit.startsWith("~/")) return `home path "${lit}"`;
    if (/(^|\/)\.\.(\/|$)/.test(lit)) return `traversal path "${lit}"`;
    if (SECRET_LITERAL_PATTERNS.some((re) => re.test(lit))) return `secret path "${lit}"`;
    if (SYSTEM_ABS_PREFIXES.some((p) => lit.startsWith(p))) return `system path "${lit}"`;
    if (lit.startsWith("/") && isReservedTmpNamespace(lit)) {
      const normal = posix.normalize(lit);
      const inWorkspace = workspaceRoots.some(
        (r) => normal === r || normal.startsWith(r.endsWith("/") ? r : `${r}/`),
      );
      if (!inWorkspace) return `cross-session tmp path "${lit}"`;
    }
  }
  return null;
}

/**
 * Extract all static file paths referenced by `open(...)` / `readFileSync(...)` /
 * `Bun.file(...)` inside a recognised inline script command. Used by
 * `shell-path-guard.ts` to enforce sandbox, cross-session `/tmp`, and symlink
 * confinement on inline script file operands.
 */
export function extractInlineScriptFilePaths(
  program: string,
  args: readonly string[],
): readonly string[] {
  const extracted = extractInlineScript(program, args);
  if (extracted === null) return [];
  const res = inspectFileAccessCalls(extracted.kind, extracted.code);
  return res.ok ? [...res.paths, ...extracted.scriptArgs] : [...extracted.scriptArgs];
}

/**
 * Fail-closed static check deciding whether `python3 -c` / `python -c` /
 * `node -e` / `bun -e` is pure local read-only data parsing/aggregation.
 */
export function classifyInlineReadScript(
  program: string,
  args: readonly string[],
  workspaceRoots: readonly string[] = [],
  isTmpScratch: (p: string) => boolean = () => false,
): InlineScriptVerdict | null {
  const extracted = extractInlineScript(program, args);
  if (extracted === null) return null;
  const { kind, code, scriptArgs } = extracted;

  for (const { re, label } of COMMON_FORBIDDEN_PATTERNS) {
    if (re.test(code)) return { safe: false, reason: `inline script contains forbidden construct (${label})` };
  }
  const langPatterns = kind === "python" ? PYTHON_FORBIDDEN_PATTERNS : JS_FORBIDDEN_PATTERNS;
  for (const { re, label } of langPatterns) {
    if (re.test(code)) return { safe: false, reason: `inline script contains forbidden ${kind} construct (${label})` };
  }

  const importIssue = kind === "python" ? validatePythonImports(code) : validateJsImports(code);
  if (importIssue !== null) return { safe: false, reason: importIssue };

  const fileAccess = inspectFileAccessCalls(kind, code);
  if (!fileAccess.ok) return { safe: false, reason: fileAccess.reason };

  for (const p of fileAccess.paths) {
    if (!isSafeInlinePath(p, workspaceRoots, isTmpScratch)) {
      return { safe: false, reason: `inline script accesses disallowed path "${p}"` };
    }
  }
  for (const arg of scriptArgs) {
    if (!isSafeInlinePath(arg, workspaceRoots, isTmpScratch)) {
      return { safe: false, reason: `inline script argument "${arg}" is a disallowed path` };
    }
  }

  const unsafeLit = findUnsafeLiteralPath(code, workspaceRoots);
  if (unsafeLit !== null) {
    return { safe: false, reason: `inline script references disallowed ${unsafeLit}` };
  }

  return { safe: true, kind, paths: fileAccess.paths };
}

/**
 * shell-execute input policy: the deterministic checks that decide whether a
 * command is refused BEFORE anything runs.
 *
 * One owner for both callers. `shellExecuteHandler` runs {@link checkShellInput}
 * at execution time; the tool's `preflight` (see `ToolDefinition.preflight`)
 * runs the same function so the framework can return the identical refusal
 * without first asking a human to approve a call that is guaranteed to fail.
 *
 * Leaf module: imports only other leaf shell modules, never `shell-execution.ts`
 * (type-only import aside), so the definition module can use it at load time.
 */
import { DEFAULT_ALLOWED_COMMANDS, OPT_IN_COMMANDS, optInCommandsNotGranted } from "./shell-command-catalog.js";
import { findBalancedParenEnd, isRedirectAmpersand, shellWords, splitCommandSegments, withoutNullRedirects } from "./shell-command-segments.js";
import { allowedRoots, type AllowedRoot } from "./path-policy.js";
import { checkShellPaths } from "./shell-path-guard.js";
import { checkShellSymlinks } from "./shell-symlink-guard.js";
import { findQuotedHeredocSpans, heredocBodyExpansion, parseHeredoc } from "./shell-heredoc.js";
import { isAllowedShellEnvKey } from "./shell-run-config.js";
import {
  collectBoundVariables,
  collectLocalBindings,
  isBoundedSleepArgs,
  SHELL_CONTROL_CLOSERS,
  SHELL_CONTROL_PREFIXES,
  stripCaseArmPrefix,
  stripCaseHeader,
  type LocalBindings,
} from "./shell-local-vars.js";
import { GIT_BLOCKED_RULES } from "./shell-git-guard.js";
import { SCRIPT_BLOCKED_RULES } from "./shell-program-guard.js";

/**
 * Rules in the default block-list that intentionally inspect quoted arguments
 * (awk/sed script programs and quoted git options like `git '--exec-path=...'`).
 */
const UNMASKED_BLOCK_PATTERNS: ReadonlySet<RegExp> = new Set(
  [...SCRIPT_BLOCKED_RULES, ...GIT_BLOCKED_RULES].map((r) => r.pattern),
);

/**
 * Test one block-list pattern against either the unmasked command (for
 * script/git rules that inspect quoted strings) or the quote-masked command.
 */
export function patternMatchesCommand(pattern: RegExp, raw: string, masked: string): boolean {
  return pattern.test(UNMASKED_BLOCK_PATTERNS.has(pattern) ? raw : masked);
}

// The run's additional roots, for the handler (shell-execution.ts) to pass in.
export { getAdditionalRoots } from "./path-policy.js";
import { scriptEscapeDenial } from "./shell-program-guard.js";
import { readOnlyGitDenial } from "./shell-git-readonly.js";
import { classifyShellCommand } from "./shell-command-effect.js";
import { findExcessiveLiteralSleep } from "./shell-sleep.js";

/** Maximum command length to prevent abuse via enormous strings. */
const MAX_COMMAND_LENGTH = 4096;

/**
 * Sanitize a command string: strip null bytes, ANSI escapes, normalize CRLF/CR
 * to unix newlines, and enforce a maximum length. Returns empty string for
 * excessively long commands (which will then be rejected as empty).
 *
 * Unix newlines are preserved so {@link splitCommandSegments} and
 * {@link parseHeredoc} can distinguish statement separators from quoted
 * strings and heredoc bodies.
 */
export function sanitizeCommand(raw: string): string {
  if (raw.length > MAX_COMMAND_LENGTH) return "";
  return raw
    .replace(/\x00/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
}

/**
 * Replace inactive literal characters inside quotes and backslash escapes with
 * spaces so regex block-list rules inspect only active shell syntax.
 *
 * - Single quotes `'...'`: contents become spaces (nothing executes in `sh`).
 * - Double quotes `"..."`: literal contents become spaces, backslash escapes
 *   (`\"`, `\$`, `` \` ``, `\\`) become spaces, while unescaped `$(`, `${`,
 *   and `` ` `` remain visible so block-list rules still catch them.
 * - Outside quotes: non-newline backslash escapes (`\<ch>`) become spaces.
 * - Single trailing heredocs: a quoted heredoc masks only its head line (its
 *   body is literal data); an unquoted heredoc masks its head line and leaves
 *   its body unmasked so destructive commands in unquoted bodies stay blocked.
 */
export function maskQuotedForBlocklist(command: string): string {
  if (command.includes("\n")) {
    const heredoc = parseHeredoc(command);
    if (heredoc !== null) {
      const maskedHead = maskQuotedSegment(heredoc.head);
      return heredoc.quoted ? maskedHead : `${maskedHead}\n${heredoc.body}`;
    }
  }
  return maskQuotedSegment(command);
}

function maskQuotedSegment(text: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = i + 1 < text.length ? text[i + 1]! : "";

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        out += ch;
      } else {
        out += ch === "\n" ? "\n" : " ";
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        if (i + 1 < text.length && '"\\$`'.includes(next)) {
          out += "  ";
          i++;
        } else if (next === "\n") {
          out += " \n";
          i++;
        } else {
          out += " ";
        }
        continue;
      }
      if (ch === '"') {
        quote = null;
        out += ch;
        continue;
      }
      if (ch === "$" && (next === "(" || next === "{")) {
        out += ch + next;
        i++;
        continue;
      }
      if (ch === "`" || ch === "\n") {
        out += ch;
        continue;
      }
      out += " ";
      continue;
    }

    if (ch === "\\") {
      if (i + 1 < text.length) {
        if (next === "\n") {
          out += "\\\n";
        } else {
          out += "  ";
        }
        i++;
      } else {
        out += " ";
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }

    out += ch;
  }

  return out;
}

/**
 * Return the first forbidden environment variable key assigned in any segment
 * (leading `KEY=val`, `env KEY=val`, or `export KEY=val` / `export KEY`), or
 * `null` when every assignment uses an allowed key per {@link isAllowedShellEnvKey}.
 */
function findForbiddenEnvKey(command: string): string | null {
  for (const seg of splitCommandSegments(command)) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const words = shellWords(trimmed);
    let i = 0;
    if (words[i] === "env") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) i++;
    }
    while (i < words.length) {
      const w = words[i]!;
      const eq = w.indexOf("=");
      if (eq <= 0) break;
      const key = w.slice(0, eq);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !key.toUpperCase().startsWith("BASH_FUNC_")) break;
      if (!isAllowedShellEnvKey(key)) return key;
      i++;
    }
    if (words[i] === "export") {
      for (const w of words.slice(i + 1)) {
        if (w.startsWith("-")) continue;
        const eq = w.indexOf("=");
        const key = eq === -1 ? w : w.slice(0, eq);
        if (key && !isAllowedShellEnvKey(key)) return key;
      }
    }
  }
  return null;
}

/**
 * Mask top-level `$(...)` command-substitution spans in one segment with `_`
 * (skipping single quotes) so `shellWords` keeps `VAR=$(cmd arg1 arg2)` as a
 * single assignment word, while returning the extracted inner commands.
 */
function maskCommandSubstitutions(segment: string): {
  readonly masked: string;
  readonly substitutions: readonly string[];
} {
  const substitutions: string[] = [];
  let masked = "";
  let q: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (q === "'") {
      if (ch === "'") q = null;
      masked += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      masked += ch + segment[++i]!;
      continue;
    }
    if (ch === "$" && segment[i + 1] === "(") {
      const end = findBalancedParenEnd(segment, i + 1);
      if (end !== -1) {
        substitutions.push(segment.slice(i + 2, end));
        masked += "_";
        i = end;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      q = q === ch ? null : ch;
    }
    masked += ch;
  }
  return { masked, substitutions };
}

function findDisallowedCommandWithBindings(
  command: string,
  allowList: ReadonlyArray<string>,
  bindings: LocalBindings,
  depth: number,
  allowUnboundedSleep = false,
): string | null {
  const trimmed = command.trim();
  if (!trimmed) return "";

  const segments = splitCommandSegments(trimmed);
  const allowBracketTest = allowList.includes("[") || allowList.includes("test");

  let hasCommand = false;
  let caseDepth = 0;
  for (const segment of segments) {
    let seg = segment.trim();
    if (!seg) continue;

    const afterCase = stripCaseHeader(seg);
    if (afterCase !== null) {
      caseDepth++;
      if (!afterCase) continue;
      seg = afterCase;
    }
    if (caseDepth > 0) {
      if (/^esac(?:\s|$)/.test(seg)) {
        caseDepth = Math.max(0, caseDepth - 1);
        continue;
      }
      const afterArm = stripCaseArmPrefix(seg);
      if (afterArm !== null) {
        if (!afterArm) continue;
        seg = afterArm;
      }
    }

    const { masked, substitutions } = maskCommandSubstitutions(seg);
    const words = shellWords(masked);
    if (words.length === 0) continue;

    const checkSubstitutions = (): string | null => {
      if (depth >= 3) return null;
      for (const inner of substitutions) {
        if (!inner.trim()) continue;
        const innerOffender = findDisallowedCommandWithBindings(inner, allowList, bindings, depth + 1, allowUnboundedSleep);
        if (innerOffender !== null && innerOffender !== "") return innerOffender;
      }
      return null;
    };

    if (words[0] === "for") {
      const subOffender = checkSubstitutions();
      if (subOffender !== null) return subOffender;
      continue;
    }

    let i = 0;
    while (i < words.length && SHELL_CONTROL_PREFIXES.has(words[i]!)) i++;
    if (i >= words.length) continue;

    const firstWord = words[i]!;
    if (SHELL_CONTROL_CLOSERS.has(firstWord)) continue;

    // Pure local variable assignments (`VAR=val`, `VAR=$(...)`, `local VAR=...`):
    // validate any inner `$(...)` commands against the allow-list.
    if (firstWord === "local") {
      const subOffender = checkSubstitutions();
      if (subOffender !== null) return subOffender;
      hasCommand = true;
      continue;
    }
    let assignIdx = i;
    while (assignIdx < words.length) {
      const w = words[assignIdx]!;
      const eq = w.indexOf("=");
      if (eq <= 0 || !IDENT_RE.test(w.slice(0, eq))) break;
      assignIdx++;
    }
    if (assignIdx === words.length && assignIdx > i) {
      const subOffender = checkSubstitutions();
      if (subOffender !== null) return subOffender;
      hasCommand = true;
      continue;
    }

    hasCommand = true;
    // Extract basename to prevent absolute-path bypass:
    // /usr/bin/wget → wget → not in defaults → blocked
    const name = firstWord.includes("/") ? firstWord.split("/").pop()! : firstWord;
    if ((name === "[" || name === "[[") && allowBracketTest) continue;
    if (name === "sleep") {
      if (allowUnboundedSleep || isBoundedSleepArgs(words.slice(i + 1), bindings)) continue;
      return "sleep";
    }
    if (!allowList.includes(name)) return name;
  }

  return hasCommand ? null : "";
}

/**
 * Find the first pipe/chain segment whose executable is not in the
 * allow-list. Returns the offender's basename, or `null` if every
 * segment is allowed. Empty input returns the sentinel `""` so callers
 * can distinguish "no command" from "all allowed".
 *
 * Used to build precise error messages — `find . | xargs wc` should
 * report `xargs` (the actual offender), not `find` (the first word).
 */
export function findDisallowedCommand(
  command: string,
  allowList: ReadonlyArray<string> = DEFAULT_ALLOWED_COMMANDS,
  allowUnboundedSleep = false,
): string | null {
  const trimmed = command.trim();
  if (!trimmed) return "";
  return findDisallowedCommandWithBindings(trimmed, allowList, collectLocalBindings(trimmed), 0, allowUnboundedSleep);
}

const EXPANSION_CONTROL_KEYWORDS = SHELL_CONTROL_PREFIXES;
const EXPANSION_WRAPPERS: ReadonlySet<string> = new Set([
  "env", "command", "exec", "time", "nice", "nohup", "timeout", "xargs", "stdbuf", "setsid",
]);
const EXPANSION_FORBIDDEN_CMDS: ReadonlySet<string> = new Set([
  "eval", "sh", "bash", "zsh", "dash", "ksh", "fish",
]);
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Validate a `${...}` parameter expansion starting at `braceIdx` (`{`).
 * Returns the closing `}` index if it references a lexically bound variable
 * with only safe slicing/defaulting (no indirect `!`, no assignment `=`/`:=`,
 * no nested `$` or backticks), or `-1` if unsafe.
 */
function safeBoundBraceExpansionEnd(command: string, braceIdx: number, bound: ReadonlySet<string>): number {
  let j = braceIdx + 1;
  if (j >= command.length) return -1;
  // Reject indirect expansion `${!v}`
  if (command[j] === "!") return -1;
  // Length form `${#v}`
  if (command[j] === "#") {
    j++;
    const start = j;
    while (j < command.length && /[A-Za-z0-9_]/.test(command[j]!)) j++;
    const name = command.slice(start, j);
    return name.length > 0 && bound.has(name) && command[j] === "}" ? j : -1;
  }
  const start = j;
  if (!/[A-Za-z_]/.test(command[j]!)) return -1;
  while (j < command.length && /[A-Za-z0-9_]/.test(command[j]!)) j++;
  const name = command.slice(start, j);
  if (!bound.has(name)) return -1;
  if (command[j] === "}") return j;

  // Check operator: allow `#`, `##`, `%`, `%%`, `:-`, `-`, `:+`, `+`, `/`, `//`, `:offset`
  // Reject assignment (`=`, `:=`), error (`?`, `:?`), or unknown operators.
  const op = command[j]!;
  const opNext = command[j + 1] ?? "";
  const safeOp =
    op === "#" ||
    op === "%" ||
    op === "/" ||
    op === "-" ||
    op === "+" ||
    (op === ":" && (opNext === "-" || opNext === "+" || /[0-9 ]/.test(opNext)));
  if (!safeOp) return -1;

  // Scan to matching `}` — reject nested `$`, backticks, or unbalanced braces.
  for (let k = j + 1; k < command.length; k++) {
    const c = command[k]!;
    if (c === "\\") {
      k++;
      continue;
    }
    if (c === "$" || c === "`" || c === "{") return -1;
    if (c === "}") return k;
  }
  return -1;
}

const URL_COMMAND_PREFIX_RE = /(?:^|[;|&\n])\s*(?:gh\s+api|curl|https?)\b/i;

/**
 * Build the refusal message for an unquoted `&` (which is always denied).
 * Distinguishes unquoted URL/query-string `&` (repair by quoting), genuine
 * trailing background `&` (suggest `background: true`), and mid-string `&`.
 */
function unquotedAmpersandDenial(command: string, index: number): string {
  let tokStart = index;
  while (tokStart > 0 && !/\s/.test(command[tokStart - 1]!)) tokStart--;
  let tokEnd = index + 1;
  while (tokEnd < command.length && !/\s/.test(command[tokEnd]!)) tokEnd++;
  const token = command.slice(tokStart, tokEnd);
  const beforeToken = command.slice(0, tokStart);
  const isUrlLikeToken =
    token.length > 1 &&
    (token.includes("?") ||
      token.includes("://") ||
      token.includes("=") ||
      (URL_COMMAND_PREFIX_RE.test(beforeToken) && token.includes("/")));
  if (isUrlLikeToken) {
    return "unquoted '&' in URL/query string is treated as a shell background operator and is not supported by shell-execute — quote the URL/path in single or double quotes (e.g. '...')";
  }
  const isTrailing = command.slice(index + 1).trim().length === 0;
  return isTrailing
    ? "background operator '&' is not supported by shell-execute (use background: true instead)"
    : "background operator '&' is not supported by shell-execute";
}

/**
 * Detect shell expansion / substitution that this tool does not support.
 *
 * In `strict` mode, all parameter expansion (`$VAR`, `${VAR}`), command
 * substitution (`$(…)`), backticks, and process substitution (`<(…)`, `>(…)`)
 * are refused.
 *
 * In `classifier` mode (`allowCommandSubstitution` + `allowBoundVariables`),
 * `$(...)` and `$v` / `"$v"` / `${v}` / safe parameter slicing are permitted
 * ONLY for variables lexically bound in the same command and ONLY in argument
 * position (never position-0 command word, never inside `eval`/`sh -c`).
 * Unbound `$VAR` (e.g. `$OPENAI_API_KEY`) remains hard-blocked.
 */
function detectShellExpansion(
  command: string,
  options?: { readonly allowCommandSubstitution?: boolean; readonly allowBoundVariables?: boolean },
): string | null {
  const allowBound = options?.allowBoundVariables === true;
  const topBound = allowBound ? collectBoundVariables(command, false) : new Set<string>();
  const heredocSpans = allowBound
    ? findQuotedHeredocSpans(command).map((s) => ({
        bodyStart: s.bodyStart,
        bodyEnd: s.bodyEnd,
        bound: collectBoundVariables(s.body, false),
      }))
    : [];
  const boundAt = (idx: number): ReadonlySet<string> => {
    const span = heredocSpans.find((s) => idx >= s.bodyStart && idx < s.bodyEnd);
    return span !== undefined ? span.bound : topBound;
  };
  let inSingle = false;
  let inDouble = false;

  // Track statement position so position-0 dynamic commands (`$cmd`, `$(echo rm)`)
  // and expansions inside `eval`/`sh` are always refused.
  let inCmdPos = true;
  let currentCmd = "";
  let currentWord = "";
  let inWord = false;
  let wordHasEquals = false;
  const substStack: Array<{
    inSingle: boolean;
    inDouble: boolean;
    inCmdPos: boolean;
    currentCmd: string;
    currentWord: string;
    inWord: boolean;
    wordHasEquals: boolean;
    parenDepth: number;
  }> = [];

  const finishWord = (): void => {
    if (!inWord) return;
    if (inCmdPos) {
      const stripped = currentWord.replace(/^["']|["']$/g, "");
      if (EXPANSION_CONTROL_KEYWORDS.has(stripped) || EXPANSION_WRAPPERS.has(stripped.split("/").pop() ?? "")) {
        // Stay in command position for the next word
      } else if (wordHasEquals && IDENT_RE.test(stripped.slice(0, stripped.indexOf("=")))) {
        // Leading VAR=val assignment: stay in command position
      } else {
        currentCmd = stripped.split("/").pop() ?? "";
        inCmdPos = false;
      }
    }
    currentWord = "";
    inWord = false;
    wordHasEquals = false;
  };

  const resetStatement = (): void => {
    finishWord();
    inCmdPos = true;
    currentCmd = "";
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = i + 1 < command.length ? command[i + 1]! : "";

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      inWord = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      inWord = true;
      continue;
    }
    // Single quotes suppress all shell expansion — skip their contents.
    if (inSingle) {
      currentWord += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      if (!inDouble || '"\\$`'.includes(next)) {
        i++;
        inWord = true;
        currentWord += next;
        continue;
      }
    }

    // Track word/statement boundaries outside double quotes
    if (!inDouble) {
      if (/\s/.test(ch)) {
        if (ch === "\n") resetStatement();
        else finishWord();
        continue;
      }
      if (ch === ";" || ch === "|") {
        resetStatement();
        if (ch === "|" && (next === "|" || next === "&")) i++;
        continue;
      }
      if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
        if (ch === "(" && (i > 0 && (command[i - 1] === "<" || command[i - 1] === ">"))) {
          // handled below
        } else if (ch === "(" && substStack.length > 0) {
          substStack[substStack.length - 1]!.parenDepth++;
          resetStatement();
          continue;
        } else if (ch === ")" && substStack.length > 0) {
          const top = substStack[substStack.length - 1]!;
          if (top.parenDepth > 0) {
            top.parenDepth--;
            resetStatement();
          } else {
            substStack.pop();
            inSingle = top.inSingle;
            inDouble = top.inDouble;
            inCmdPos = top.inCmdPos;
            currentCmd = top.currentCmd;
            currentWord = top.currentWord;
            inWord = top.inWord;
            wordHasEquals = top.wordHasEquals;
          }
          continue;
        } else {
          resetStatement();
          continue;
        }
      }
    }

    // $VAR / ${VAR} / $(...) — variable and command substitution.
    // A `$` followed by a digit (e.g. `$5`) is not a shell variable, so allow it.
    if (ch === "$" && /[A-Za-z_{(]/.test(next)) {
      const atPositionZero = inCmdPos && !wordHasEquals;
      if (next === "(") {
        if (options?.allowCommandSubstitution === true) {
          if (atPositionZero) {
            return "command substitution $(...) in command position is not supported by shell-execute";
          }
          // Push outer quote & statement state and reset for inside $(...) so inner
          // whitespace and position-0 checks work even when $(...) is inside "...".
          substStack.push({
            inSingle,
            inDouble,
            inCmdPos,
            currentCmd,
            currentWord,
            inWord: true,
            wordHasEquals,
            parenDepth: 0,
          });
          inSingle = false;
          inDouble = false;
          inCmdPos = true;
          currentCmd = "";
          currentWord = "";
          inWord = false;
          wordHasEquals = false;
          i++; // consume '('
          continue;
        }
        return "shell variable/command expansion ($…) is not supported by shell-execute";
      }
      if (allowBound) {
        if (atPositionZero) {
          return "dynamic variable expansion in command position is not supported by shell-execute";
        }
        if (EXPANSION_FORBIDDEN_CMDS.has(currentCmd)) {
          return `shell variable expansion inside "${currentCmd}" is not supported by shell-execute`;
        }
        const effectiveBound = boundAt(i);
        if (next === "{") {
          const end = safeBoundBraceExpansionEnd(command, i + 1, effectiveBound);
          if (end !== -1) {
            inWord = true;
            i = end;
            continue;
          }
          return "unbound or unsafe ${...} parameter expansion is not supported by shell-execute";
        }
        // Plain $VAR
        let j = i + 1;
        while (j < command.length && /[A-Za-z0-9_]/.test(command[j]!)) j++;
        const name = command.slice(i + 1, j);
        if (effectiveBound.has(name)) {
          inWord = true;
          i = j - 1;
          continue;
        }
        return `unbound shell variable "$${name}" is not supported by shell-execute`;
      }
      return "shell variable/command expansion ($…) is not supported by shell-execute";
    }
    // Backtick command substitution.
    if (ch === "`") {
      return "backtick command substitution is not supported by shell-execute";
    }
    // Process substitution <(…) / >(…) — only meaningful outside quotes.
    if ((ch === "<" || ch === ">") && next === "(" && !inDouble) {
      return "process substitution <(...)/>(...) is not supported by shell-execute";
    }
    // Backgrounding `&` — mid-string or trailing — escapes the timeout and the
    // splitter (`sleep 100 & evil`). `&&` chaining is fine, and so is an `&` inside a
    // redirect (`2>&1`, `>&2`, `&>f`, `|&`): see isRedirectAmpersand.
    if (ch === "&" && !inDouble) {
      if (next === "&") {
        resetStatement();
        i++; // consume the second '&' of a legitimate && chain
        continue;
      }
      if (!isRedirectAmpersand(command, i)) {
        return unquotedAmpersandDenial(command, i);
      }
    }

    inWord = true;
    currentWord += ch;
    if (ch === "=" && !inDouble && !wordHasEquals) wordHasEquals = true;
  }

  return null;
}

// Path confinement (allowed roots, `~`, read-only roots): ./shell-path-guard.ts.

/**
 * Labelled blocked-command rule. The `reason` is surfaced in refusals so
 * callers know *which* policy fired. `alternative` names a command that does
 * the same job safely; the refusal suggests it only when the effective
 * allow-list grants it (see {@link blockedRuleMessage}).
 */
export interface BlockedCommandRule {
  readonly pattern: RegExp;
  readonly reason: string;
  readonly alternative?: {
    /** The command the hint relies on (e.g. `xargs`). */
    readonly command: string;
    /** Hint shown when `command` is allowed. */
    readonly hint: string;
    /** Hint shown when it is not; must name no command. */
    readonly fallback: string;
  };
}

/**
 * Refusal text for a fired rule, judged against the allow-list the call ran
 * under: the alternative is suggested only if that list grants it, otherwise
 * the text says it is not enabled and how a developer grants it.
 */
export function blockedRuleMessage(
  rule: BlockedCommandRule,
  allowedCommands: ReadonlyArray<string>,
): string {
  const alt = rule.alternative;
  if (!alt) return rule.reason;
  return allowedCommands.includes(alt.command)
    ? `${rule.reason} — ${alt.hint}`
    : `${rule.reason} — ${alt.fallback} (${alt.command} is not enabled; a developer grants it via additionalCommands)`;
}

/** How the static program-name allow-list is applied. */
export interface ShellAllowlistConfig {
  /**
   * `"strict"` (default): a program must be on the allow-list. `"classifier"`:
   * the static program-name check is skipped so an unfamiliar dev command
   * (`bun`, `python3`, `cargo`) reaches `classifyShellCommand` and the tool
   * policy gate (allow, require approval, or deny) instead of a hard refusal.
   * Only that one check is skipped: the block-list, shell-expansion, script
   * escape, secret-path and workspace-root checks still run, and `readOnlyShell`
   * still refuses anything not proven read. `readOnlyShellConfig` forces `"strict"`.
   */
  readonly allowlistMode?: "strict" | "classifier";
}

/** The resolved policy {@link checkShellInput} enforces. */
export interface ShellInputPolicy extends ShellAllowlistConfig {
  /** Every executable the tool may run (base list plus grants). */
  readonly allowedCommands: ReadonlyArray<string>;
  /** Labelled block-list rules (default table, or the caller's patterns). */
  readonly blockedRules: ReadonlyArray<BlockedCommandRule>;
  /** True when `blockedRules` came from a caller-supplied pattern list (sees the raw command). */
  readonly customBlocklist: boolean;
  /** Read-only git/gh preset on. */
  readonly gitReadOnly: boolean;
  /** Read-only shell: refuse any command `classifyShellCommand` does not prove `"read"`. */
  readonly readOnlyShell?: boolean;
  /** Commands the read-only preset lets through after a human approves. */
  readonly approvalCommands?: ReadonlyArray<string>;
  /** Configured command timeout in ms (default 30_000); used to reject literal `sleep <n>` exceeding it upfront. */
  readonly timeoutMs?: number;
  /** True when the caller explicitly opted into `sleep` via `additionalCommands`/`commandAccess`, allowing durations > 10s. */
  readonly allowUnboundedSleep?: boolean;
}

/** Outcome of {@link checkShellInput}. */
export type ShellInputVerdict =
  | { readonly denied: false; readonly command: string }
  | {
      readonly denied: true;
      /** The exact text the model sees as the refusal. */
      readonly error: string;
      /** Audit record for the attempt; absent when the handler audits nothing for this denial. */
      readonly audit?: { readonly command: string; readonly reason: string };
    };

/**
 * Run every deterministic input check, in execution order, and return the first
 * refusal. Pure: no I/O, no audit callback.
 *
 * `sandboxDir`: a string is the resolved working directory (cwd-dependent checks
 * run); `null` means the configured directory is unusable (a refusal); `undefined`
 * means the directory is not known yet (preflight), so the path-confinement check
 * is skipped and a refusal whose text names the directory (`cd`) is not decided.
 *
 * `additionalRoots`: directories a developer granted besides `sandboxDir`
 * (./path-policy.ts); default none.
 */
export function checkShellInput(
  args: Record<string, unknown>,
  policy: ShellInputPolicy,
  sandboxDir: string | null | undefined,
  additionalRoots: ReadonlyArray<AllowedRoot> = [],
): ShellInputVerdict {
  const deny = (error: string, audit?: { command: string; reason: string }): ShellInputVerdict => ({
    denied: true,
    error,
    ...(audit ? { audit } : {}),
  });

  // ── 0. Validate input type ──
  if (typeof args.command !== "string" || !args.command.trim()) {
    return deny("Command must be a non-empty string");
  }

  // ── 0b. Validate sandbox dir resolved ──
  if (sandboxDir === null) {
    return deny("Working directory is outside the sandbox (/tmp). Set allowUnsafeCwd to override.");
  }

  // ── 1. Sanitize ──
  const command = sanitizeCommand(args.command);
  if (!command) {
    return deny("Command is empty after sanitization (too long or only control characters)", {
      command: args.command,
      reason: "sanitization-empty",
    });
  }
  const refuse = (reason: string, error: string): ShellInputVerdict => deny(error, { command, reason });

  // ── 1b. Read-only shell: only a command proven `read` runs (fail-closed) ──
  if (policy.readOnlyShell === true) {
    const effect = classifyShellCommand(command, { allowInlineScriptRead: false });
    if (effect.effect !== "read") {
      return refuse(
        "read-only-shell",
        `Read-only shell: this command is classified "${effect.effect}" (${effect.reason}) and is refused. Only commands that read (ls, cat, git log, rg, jq, ...) run here.`,
      );
    }
  }

  // ── 1c. Forbidden env assignments (hard-blocked in all modes) ──
  const forbiddenEnv = findForbiddenEnvKey(command);
  if (forbiddenEnv !== null) {
    return refuse(
      "forbidden-env",
      `Command blocked by security policy: environment variable "${forbiddenEnv}" is forbidden (loader/runtime/shell-startup override)`,
    );
  }

  // ── 2. Allow-list check ──
  const disallowed =
    policy.allowlistMode === "classifier"
      ? null
      : findDisallowedCommand(command, policy.allowedCommands, policy.allowUnboundedSleep === true);
  if (disallowed !== null) {
    const firstWord = command.split(/\s+/)[0] ?? "";
    const offender = disallowed || firstWord;
    // `cd` can never work: each call is a fresh `sh -c` with cwd fixed at
    // the sandbox root — name the truth instead of a dead-end denial.
    if (offender === "cd") {
      if (sandboxDir === undefined) return { denied: false, command };
      return refuse(
        "not-in-allowlist",
        `cd does not persist between calls — the shell already starts in the sandbox root ${sandboxDir}; use paths relative to it`,
      );
    }
    // Hint when the offender is opt-in (e.g. xargs/curl/node): tells the
    // caller the command exists in the framework but must be granted.
    const optInHint = OPT_IN_COMMANDS.includes(offender)
      ? ` ("${offender}" is opt-in — add it to additionalCommands to grant access)`
      : "";
    const segmentNote =
      disallowed && disallowed !== firstWord ? ` (in pipeline segment "${disallowed}")` : "";
    // Neither allowlisted nor opt-in-grantable: name what IS available
    // so the model self-redirects. Skipped when optInHint fired.
    const redirectHint = optInHint
      ? ""
      : ` Allowed commands: ${policy.allowedCommands.join(", ")}.` +
        ` Commands requiring developer opt-in: ${optInCommandsNotGranted(policy.allowedCommands).join(", ")}`;
    return refuse(
      "not-in-allowlist",
      `Command "${offender}" is not in the allowed commands list${segmentNote}${optInHint}${redirectHint}`,
    );
  }

  // ── 2b. Reject literal `sleep <n>` exceeding configured foreground timeout upfront ──
  if (args.background !== true) {
    const timeoutMs = policy.timeoutMs ?? 30_000;
    const excessiveSleepSec = findExcessiveLiteralSleep(command, timeoutMs);
    if (excessiveSleepSec !== null) {
      const timeoutSec = Math.round((timeoutMs / 1000) * 100) / 100;
      return refuse(
        "sleep-exceeds-timeout",
        `Command rejected: literal "sleep ${excessiveSleepSec}s" exceeds the shell command timeout (${timeoutSec}s) and would always be killed. Shorten the sleep duration, poll in shorter steps, or use background: true.`,
      );
    }
  }

  // ── 3. Block-list check (default rules inspect unquoted syntax and skip redirects to exactly /dev/null) ──
  const classifierMode = policy.allowlistMode === "classifier";
  const rawScanned = policy.customBlocklist ? command : withoutNullRedirects(command);
  const maskedScanned = policy.customBlocklist ? command : maskQuotedForBlocklist(rawScanned);
  const blocked = policy.blockedRules.find(
    (rule) =>
      !(
        classifierMode &&
        !policy.customBlocklist &&
        (rule.reason.startsWith("$(...)") || rule.reason.startsWith("${...}"))
      ) &&
      (policy.customBlocklist
        ? rule.pattern.test(rawScanned)
        : patternMatchesCommand(rule.pattern, rawScanned, maskedScanned)),
  );
  if (blocked) {
    return refuse("blocked-pattern", `Command blocked by security policy: ${blockedRuleMessage(blocked, policy.allowedCommands)}`);
  }

  // ── 3b. Shell expansion / substitution check ──
  // A heredoc body is data to `sh`, so the quote-aware scan covers the command line only;
  // an unquoted body is scanned for the expansions `sh` performs there.
  const heredoc = command.includes("\n") ? parseHeredoc(command) : null;
  const expansionOpts = classifierMode
    ? { allowCommandSubstitution: true, allowBoundVariables: true }
    : undefined;
  const expansionIssue =
    heredoc === null
      ? detectShellExpansion(command, expansionOpts)
      : detectShellExpansion(heredoc.head, expansionOpts) ?? (heredoc.quoted ? null : heredocBodyExpansion(heredoc.body));
  if (expansionIssue !== null) {
    return refuse("shell-expansion", `Command blocked by security policy: ${expansionIssue}`);
  }

  // ── 3d. sed/awk programs: deny-by-default parse (always on; a boundary, not a policy) ──
  const scriptDenial = scriptEscapeDenial(command, policy.allowedCommands);
  if (scriptDenial !== null) {
    return refuse("script-escape", `Command blocked by security policy: ${scriptDenial}`);
  }

  // ── 3c. Read-only git/gh preset: allow-list of subcommands ──
  const gitDenial = policy.gitReadOnly ? readOnlyGitDenial(command, policy.approvalCommands) : null;
  if (gitDenial !== null) {
    return refuse("git-read-only", `Command blocked by security policy: ${gitDenial}`);
  }

  // ── 4. Path safety check (needs the resolved working directory) ──
  // The verdict's command has `~` expanded to the real home (the shell runs with a scratch HOME).
  if (sandboxDir !== undefined) {
    const paths = checkShellPaths(command, withoutNullRedirects(command), sandboxDir, additionalRoots);
    if (!paths.ok) return refuse("unsafe-path", paths.error);
    // The path guard is lexical; the read-only shell must also not follow symlinks out of the roots.
    if (policy.readOnlyShell === true) {
      const links = checkShellSymlinks(paths.command, sandboxDir, allowedRoots(sandboxDir, additionalRoots));
      if (!links.ok) return refuse("unsafe-symlink", links.error);
      return { denied: false, command: links.command };
    }
    return { denied: false, command: paths.command };
  }

  return { denied: false, command };
}

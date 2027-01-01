/**
 * Shared control-flow keyword helpers and lexical local-variable binding
 * analysis used by both `shell-input-denial.ts` (allow-list + expansion check)
 * and `shell-command-effect.ts` (effect classification).
 *
 * Pure leaf module: depends only on `shell-command-segments.ts`,
 * `shell-run-config.ts`, and `shell-sleep.ts`.
 */
import { shellWords, splitCommandSegments } from "./shell-command-segments.js";
import { findQuotedHeredocSpans } from "./shell-heredoc.js";
import { isAllowedShellEnvKey } from "./shell-run-config.js";
import { MAX_READ_ONLY_SLEEP_SECONDS, parseLiteralSleepSeconds } from "./shell-sleep.js";

/** Control-flow prefix keywords that precede an inner command on the same segment. */
export const SHELL_CONTROL_PREFIXES: ReadonlySet<string> = new Set([
  "if", "then", "else", "elif", "do", "while", "until", "!", "{",
]);

/** Closing/neutral control-flow keywords that carry no external command of their own. */
export const SHELL_CONTROL_CLOSERS: ReadonlySet<string> = new Set([
  "done", "fi", "esac", "}", "break", "continue",
]);

const READ_VALUE_FLAGS = new Set(["p", "t", "n", "N", "d", "u", "i"]);
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BOUND_SLEEP_VAR_RE = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}$`]+))?\})$/;

/** Lexically bound local variables collected from a single shell command string. */
export interface LocalBindings {
  /** Variable names bound in the command (all pass `isAllowedShellEnvKey`). */
  readonly bound: ReadonlySet<string>;
  /** Literal (non-expansion) values assigned to each variable, when statically visible. */
  readonly literalValues: ReadonlyMap<string, readonly string[]>;
  /** Variables that receive at least one dynamic assignment (`$...` or `` `...` ``). */
  readonly hasDynamic: ReadonlySet<string>;
}

/**
 * Strip a leading `case` arm pattern prefix (e.g. `200) echo ok`, `*) rm x`,
 * `(a|b) echo ok`) from `segment`. Returns the remainder after `)` when a case
 * arm prefix is present, or `null` when `segment` does not start with one.
 */
export function stripCaseArmPrefix(segment: string): string | null {
  let i = 0;
  while (i < segment.length && /\s/.test(segment[i]!)) i++;
  if (i >= segment.length) return null;
  if (segment[i] === "(") i++;
  let q: "'" | '"' | null = null;
  let sawChar = false;
  for (; i < segment.length; i++) {
    const ch = segment[i]!;
    if (q === "'") {
      if (ch === "'") q = null;
      sawChar = true;
      continue;
    }
    if (q === '"') {
      if (ch === "\\" && i + 1 < segment.length) {
        i++;
      } else if (ch === '"') {
        q = null;
      }
      sawChar = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      i++;
      sawChar = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      sawChar = true;
      continue;
    }
    if (ch === ")") {
      return sawChar ? segment.slice(i + 1).trim() : null;
    }
    // Unquoted whitespace or command separator before `)` means this is not a single case pattern arm.
    if (/[\s;&]/.test(ch)) return null;
    sawChar = true;
  }
  return null;
}

/**
 * Strip a leading `case <word> in` header from `segment`, returning the text
 * after `in` (which may be empty or an inline arm like `200) echo ok`), or
 * `null` when `segment` does not start with `case`.
 */
export function stripCaseHeader(segment: string): string | null {
  const m = /^\s*case\s+/.exec(segment);
  if (m === null) return null;
  let q: "'" | '"' | null = null;
  for (let i = m[0].length; i < segment.length; i++) {
    const ch = segment[i]!;
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (q === '"') {
      if (ch === "\\" && i + 1 < segment.length) i++;
      else if (ch === '"') q = null;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      continue;
    }
    if (
      segment.slice(i, i + 2) === "in" &&
      (i === 0 || /\s/.test(segment[i - 1]!)) &&
      (i + 2 === segment.length || /[\s;(]/.test(segment[i + 2]!))
    ) {
      return segment.slice(i + 2).trim();
    }
  }
  return "";
}

/**
 * True when a `$(...)` starting at `idx` in `seg` is the RHS of a pure local
 * variable assignment (e.g. `status=$(curl ...)` or `do status="$(curl ...)"`),
 * with no command word preceding the assignment.
 */
export function isAssignmentRhs(seg: string, idx: number): boolean {
  const prefix = seg.slice(0, idx).replace(/"$/, "");
  if (prefix.length === 0 || /\s$/.test(prefix)) return false;
  const words = shellWords(prefix);
  let i = 0;
  while (i < words.length && SHELL_CONTROL_PREFIXES.has(words[i]!)) i++;
  if (words[i] === "local") i++;
  if (i >= words.length) return false;
  for (; i < words.length; i++) {
    const w = words[i]!;
    const eq = w.indexOf("=");
    if (eq <= 0 || !IDENT_RE.test(w.slice(0, eq))) return false;
  }
  return true;
}

/**
 * Collect lexically bound local variables and their statically visible literal
 * values from one shell command string (`for v in ...`, `while read v`,
 * `v=...`, `local v=...`, `export v=...`, `readonly v=...`). When
 * `includeHeredocBodies` is true (default), assignments inside terminated
 * quoted heredoc bodies (`<<'EOF'`) are also collected.
 */
export function collectLocalBindings(command: string, includeHeredocBodies = true): LocalBindings {
  const bound = new Set<string>();
  const literalValues = new Map<string, string[]>();
  const hasDynamic = new Set<string>();

  const add = (name: string, rhs?: string): void => {
    if (!IDENT_RE.test(name) || !isAllowedShellEnvKey(name)) return;
    bound.add(name);
    if (rhs === undefined) {
      hasDynamic.add(name);
      return;
    }
    if (/[$`]/.test(rhs)) {
      hasDynamic.add(name);
    } else {
      const list = literalValues.get(name) ?? [];
      list.push(rhs);
      literalValues.set(name, list);
    }
  };

  const scan = (src: string): void => {
    for (const rawSeg of splitCommandSegments(src)) {
      let seg = rawSeg.trim();
      if (!seg) continue;
      const afterCase = stripCaseHeader(seg);
      if (afterCase !== null) seg = afterCase;
      const afterArm = stripCaseArmPrefix(seg);
      if (afterArm !== null) seg = afterArm;
      const words = shellWords(seg);
      let i = 0;
      while (i < words.length && SHELL_CONTROL_PREFIXES.has(words[i]!)) i++;
      if (i >= words.length) continue;

      if (words[i] === "for") {
        const name = words[i + 1];
        if (name !== undefined) add(name);
        continue;
      }

      if (words[i] === "local" || words[i] === "export" || words[i] === "readonly") {
        for (const w of words.slice(i + 1)) {
          if (w.startsWith("-")) continue;
          const eq = w.indexOf("=");
          if (eq === -1) add(w);
          else add(w.slice(0, eq), w.slice(eq + 1));
        }
        continue;
      }

      while (i < words.length) {
        const w = words[i]!;
        const eq = w.indexOf("=");
        if (eq <= 0) break;
        const key = w.slice(0, eq);
        if (!IDENT_RE.test(key)) break;
        add(key, w.slice(eq + 1));
        i++;
      }

      if (words[i] === "read") {
        for (let j = i + 1; j < words.length; j++) {
          const w = words[j]!;
          if (w === "--") {
            for (const rest of words.slice(j + 1)) add(rest);
            break;
          }
          if (w.startsWith("-") && w.length > 1) {
            const flags = w.slice(1);
            const last = flags[flags.length - 1]!;
            if (flags.includes("a")) {
              const arr = flags.slice(flags.indexOf("a") + 1) || words[++j];
              if (arr !== undefined) add(arr);
            } else if (READ_VALUE_FLAGS.has(last)) {
              j++;
            }
            continue;
          }
          add(w);
        }
      }
    }
  };

  scan(command);
  if (includeHeredocBodies) {
    for (const span of findQuotedHeredocSpans(command)) {
      scan(span.body);
    }
  }
  return { bound, literalValues, hasDynamic };
}

/**
 * Convenience wrapper returning only the set of lexically bound variable names.
 */
export function collectBoundVariables(command: string, includeHeredocBodies = true): ReadonlySet<string> {
  return collectLocalBindings(command, includeHeredocBodies).bound;
}

/**
 * True when `sleep` is called with a single argument referencing a lexically
 * bound local variable (e.g. `$retry_after`, `"$after"`, `${after:-1}`) whose
 * statically visible literal values (if any) do not exceed `MAX_READ_ONLY_SLEEP_SECONDS`.
 * Unbound variables (`$DELAY`, `$SECRET`) always return `false`.
 */
export function isBoundSleepArgs(args: readonly string[], bindings: LocalBindings): boolean {
  if (args.length !== 1) return false;
  const m = BOUND_SLEEP_VAR_RE.exec(args[0]!);
  if (m === null) return false;
  const name = m[1] ?? m[2]!;
  if (!bindings.bound.has(name)) return false;
  const fallback = m[3];
  if (fallback !== undefined) {
    const fallbackSecs = parseLiteralSleepSeconds([fallback]);
    if (fallbackSecs === null || fallbackSecs > MAX_READ_ONLY_SLEEP_SECONDS) return false;
  }
  if (!bindings.hasDynamic.has(name)) {
    const literals = bindings.literalValues.get(name);
    if (literals !== undefined && literals.length > 0) {
      for (const val of literals) {
        const secs = parseLiteralSleepSeconds([val]);
        if (secs === null || secs > MAX_READ_ONLY_SLEEP_SECONDS) return false;
      }
    }
  }
  return true;
}

/**
 * True when `sleep` operands represent bounded read-only pacing: either a
 * literal duration `<= MAX_READ_ONLY_SLEEP_SECONDS` (10s) or a single
 * lexically-bound local variable whose statically visible literals are `<= 10s`.
 */
export function isBoundedSleepArgs(args: readonly string[], bindings: LocalBindings): boolean {
  const secs = parseLiteralSleepSeconds(args);
  if (secs !== null) return secs <= MAX_READ_ONLY_SLEEP_SECONDS;
  return isBoundSleepArgs(args, bindings);
}

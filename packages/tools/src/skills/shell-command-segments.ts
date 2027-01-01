/**
 * Quote-aware command-line splitting shared by shell-execute's allow-list
 * (skills/shell-execution.ts) and the read-only git/gh check
 * (skills/shell-git-readonly.ts). Leaf module: imports nothing.
 */

const HEREDOC_OP_RE = /^<<(-?)[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))/;

/**
 * Split a (potentially chained) command pipeline into segments on `&&`,
 * `||`, `;`, `|`, `|&`, and unquoted newlines — but only outside quoted
 * strings, backslash line continuations, and heredoc bodies so jq filters like
 * `'.[] | .field'` and multiline heredocs are preserved. The `|` of a `>|`
 * redirect does not split.
 */
export function splitCommandSegments(trimmed: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingleQuote = false;
  let inDoubleQuote = false;
  const pendingHeredocs: { dash: boolean; delimiter: string }[] = [];

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    const next = i + 1 < trimmed.length ? trimmed[i + 1] : "";

    if (inSingleQuote) {
      if (ch === "'") inSingleQuote = false;
      current += ch;
      continue;
    }
    if (inDoubleQuote) {
      if (ch === "\\" && i + 1 < trimmed.length) {
        current += ch + trimmed[++i]!;
        continue;
      }
      if (ch === '"') inDoubleQuote = false;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < trimmed.length) {
      current += ch + trimmed[++i]!;
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      current += ch;
      continue;
    }

    // Track unquoted heredoc operators (`<<` / `<<-`, not here-string `<<<`).
    if (ch === "<" && next === "<" && trimmed[i + 2] !== "<") {
      const match = HEREDOC_OP_RE.exec(trimmed.slice(i));
      if (match !== null) {
        pendingHeredocs.push({ dash: match[1] === "-", delimiter: match[2] ?? match[3] ?? match[4]! });
        current += match[0];
        i += match[0].length - 1;
        continue;
      }
    }

    if (ch === "\n") {
      if (pendingHeredocs.length > 0) {
        // Consume every pending heredoc body before resuming statement splitting.
        while (pendingHeredocs.length > 0 && i < trimmed.length) {
          const hd = pendingHeredocs.shift()!;
          while (i < trimmed.length && trimmed[i] === "\n") {
            const lineStart = i + 1;
            let lineEnd = trimmed.indexOf("\n", lineStart);
            if (lineEnd === -1) lineEnd = trimmed.length;
            const line = trimmed.slice(lineStart, lineEnd);
            current += "\n" + line;
            i = lineEnd;
            const candidate = hd.dash ? line.replace(/^\t+/, "") : line;
            if (candidate === hd.delimiter) break;
          }
        }
        // If there is another newline right after the terminator, split there.
        if (i < trimmed.length && trimmed[i] === "\n") {
          segments.push(current.trim());
          current = "";
        }
        continue;
      }
      segments.push(current.trim());
      current = "";
      continue;
    }

    // `>|` overrides noclobber: a redirect operator, so its `|` is no pipe.
    if (ch === "|" && trimmed[i - 1] === ">") {
      current += ch;
      continue;
    }
    // `|&` pipes stdout and stderr: a pipe, so the next word starts a segment.
    if (ch === "|" && next === "&") {
      segments.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|") {
      segments.push(current.trim());
      current = "";
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      segments.push(current.trim());
      current = "";
      i += 1; // consume second operator char
      continue;
    }

    current += ch;
  }
  segments.push(current.trim());
  return segments;
}

/**
 * Split one segment into the words `sh` would pass as argv: whitespace
 * outside quotes separates words, quotes are removed, and a backslash escapes
 * the next character (inside double quotes only `"`, `\`, `$` and backtick,
 * as in sh). So `git 'con'fig` yields
 * `["git", "config"]`, the word git receives. Expansions are not handled;
 * shell-execute refuses them before this runs.
 */
export function shellWords(segment: string): string[] {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      // Inside double quotes a backslash escapes only " \ $ and backtick.
      if (ch === "\\" && i + 1 < segment.length && '"\\$`'.includes(segment[i + 1]!)) current += segment[++i]!;
      else if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      current += segment[++i]!;
      inWord = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inWord) words.push(current);
      current = "";
      inWord = false;
      continue;
    }
    current += ch;
    inWord = true;
  }
  if (inWord) words.push(current);
  return words;
}

/**
 * True when the unquoted `&` at index `i` belongs to a redirect rather than
 * backgrounding a command: right after `<` or `>` (fd dup such as `2>&1`,
 * `>&2`, `<&0`), right after `|` (`|&` pipes stderr too), or right before `>`
 * (`&>file`, `&>>file`). Every other lone `&` runs the command in the
 * background.
 *
 * @example
 * isRedirectAmpersand("make 2>&1", 7); // true
 * isRedirectAmpersand("sleep 1 & ls", 8); // false
 */
export function isRedirectAmpersand(command: string, i: number): boolean {
  const prev = i > 0 ? command[i - 1] : "";
  return prev === "<" || prev === ">" || prev === "|" || command[i + 1] === ">";
}

const GLUED_SHORT_GIT_REF_RE = /^-[A-Za-z]refs\/(?:heads|tags|remotes|notes|pull|stash)\//;
const LONG_FLAG_GIT_REF_RE = /^--refs\/(?:heads|tags|remotes|notes|pull|stash)\//;

/**
 * Words of `command` that may name a file, for the sandbox path check. Splits
 * on whitespace and on the redirect and control characters `< > & | ;`, so a
 * glued redirect target (`2>/etc/x`, `&>../x`, `cmd>/x`) is its own word.
 * Splitting more than sh does only adds words to check.
 */
export function pathCandidateTokens(command: string): string[] {
  const tokens: string[] = [];
  for (const token of command.split(/[\s<>&|;]+/)) {
    if (token === "") continue;
    tokens.push(token);
    // An option can carry its path glued on: `--output=/tmp/x`, `-o/tmp/x`, `-o=../x`.
    // Check the value too, or the path rule only sees tokens that start with `/`.
    const option = token.replace(/^["']/, "");
    if (!option.startsWith("-")) continue;
    const eq = option.indexOf("=");
    const slash = option.indexOf("/");
    // A lone `/` is a delimiter (`cut -d/`, `sort -t/`), not a path.
    // When `=` precedes `/`, the slash sits inside an `=value` (e.g. `--base=refs/heads/main`),
    // so only check the `=value` itself rather than slicing a bogus absolute path at `/`.
    // Likewise a glued short-option (`-brefs/heads/main`) or long-flag (`--refs/heads/main`)
    // git ref without `..` is a ref, not `/heads/main`.
    if (eq !== -1 && (slash === -1 || eq < slash)) {
      if (option.length - eq > 2) tokens.push(option.slice(eq + 1));
    } else if (
      (GLUED_SHORT_GIT_REF_RE.test(option) || LONG_FLAG_GIT_REF_RE.test(option)) &&
      !option.includes("..")
    ) {
      tokens.push(option.slice(2));
    } else if (slash !== -1 && option.length - slash > 1) {
      tokens.push(option.slice(slash));
    }
  }
  return tokens;
}

/** Characters that end an unquoted shell word. */
const WORD_END = /[\s<>&|;()]/;

/**
 * `command` with every redirect whose target word is exactly `/dev/null`
 * blanked out: `2>/dev/null`, `>/dev/null`, `1>/dev/null`, `&>/dev/null`,
 * `>>/dev/null`, `2>>/dev/null`, `>&/dev/null`, `</dev/null`, with or
 * without a space before the target and with the target quoted or not. Each
 * blanked character becomes a space, so nothing else shifts or joins.
 *
 * The target is read as sh reads a word: it ends at unquoted whitespace or at
 * `< > & | ; ( )`, and its quotes are removed before the comparison. So
 * `2>/dev/null>/etc/x` blanks only `2>/dev/null` and leaves `>/etc/x` for the
 * checks, and `>/dev/null2`, `>/dev/null/x` and `>/dev/./sda` stay as written.
 * Here-documents (`<<`) are left alone.
 *
 * shell-execute runs its default block-list and its sandbox path check on
 * this text, so discarding output is allowed while every other `/dev/` path
 * is still refused. The command that runs is the original one.
 *
 * @example
 * withoutNullRedirects("make 2>/dev/null"); // "make            "
 * withoutNullRedirects("cat x >/dev/sda"); // unchanged
 */
export function withoutNullRedirects(command: string): string {
  const chars = command.split("");
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === "\\") i++;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch !== "<" && ch !== ">") continue;
    if (ch === "<" && command[i + 1] === "<") {
      i++; // here-document operator: its word is a delimiter, not a file
      continue;
    }
    // Operator start: a leading `&` (`&>`), or fd digits that begin a word (`2>`).
    let start = i;
    if (ch === ">" && command[i - 1] === "&") start = i - 1;
    else {
      let d = i;
      while (d > 0 && /\d/.test(command[d - 1]!)) d--;
      if (d < i && (d === 0 || WORD_END.test(command[d - 1]!))) start = d;
    }
    // Operator end: `>>`, `>|`, `>&`, `<>`, `<&` take one more character.
    let end = i + 1;
    if ((ch === ">" && /[>|&]/.test(command[end] ?? "")) || (ch === "<" && /[>&]/.test(command[end] ?? ""))) end++;
    // Target word: optional blanks, then characters up to an unquoted word end.
    let w = end;
    while (w < command.length && (command[w] === " " || command[w] === "\t")) w++;
    let wordEnd = w;
    let q: "'" | '"' | null = null;
    while (wordEnd < command.length) {
      const c = command[wordEnd]!;
      if (q !== null) {
        if (c === q) q = null;
        else if (q === '"' && c === "\\") wordEnd++;
      } else if (c === "\\") wordEnd++;
      else if (c === "'" || c === '"') q = c;
      else if (WORD_END.test(c)) break;
      wordEnd++;
    }
    const target = shellWords(command.slice(w, Math.min(wordEnd, command.length)));
    if (target.length === 1 && target[0] === "/dev/null") {
      for (let k = start; k < wordEnd && k < chars.length; k++) chars[k] = " ";
      i = wordEnd - 1;
    } else {
      i = end - 1;
    }
  }
  return chars.join("");
}

/**
 * True when `command` has an output redirect (`>`, `>>`, `>|`, `&>`, `2>`,
 * `>&file`) outside quotes. An escaped `\>` is a literal character, not a
 * redirect. A file-descriptor dup (`2>&1`, `>&2`, `2>&-`) writes no file, so
 * it does not count.
 */
export function hasOutputRedirect(command: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === "\\") i++;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === ">") {
      const dup = /^&(?:\d+|-)(?=$|[\s|;&<>)])/.exec(command.slice(i + 1));
      if (dup === null) return true;
      i += dup[0].length;
    }
  }
  return false;
}

/** Split a shell command on newlines outside quotes. */
export function splitLines(command: string): string[] {
  const lines: string[] = [];
  let current = "";
  let q: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (q !== null) {
      if (ch === q) q = null;
      else if (q === '"' && ch === "\\") current += command[i++]!;
      current += ch;
      continue;
    }
    if (ch === "\\") {
      current += ch + (command[++i] ?? "");
      continue;
    }
    if (ch === "'" || ch === '"') q = ch;
    if (ch === "\n" || ch === "\r") {
      lines.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  lines.push(current);
  return lines;
}

/** Split one line into top-level segments, respecting quotes and balanced `$(...)`/`(...)` spans. */
export function splitTopLevelSegments(line: string): Array<{ readonly text: string; readonly pipedFromPrev: boolean }> {
  const segments: Array<{ readonly text: string; readonly pipedFromPrev: boolean }> = [];
  let current = "";
  let pipedFromPrev = false;
  let q: "'" | '"' | null = null;
  let parenDepth = 0;

  const push = (nextPiped: boolean): void => {
    const trimmed = current.trim();
    if (trimmed !== "") segments.push({ text: trimmed, pipedFromPrev });
    current = "";
    pipedFromPrev = nextPiped;
  };

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    const next = i + 1 < line.length ? line[i + 1]! : "";
    if (q === "'") {
      if (ch === "'") q = null;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      current += ch + line[++i]!;
      continue;
    }
    if (ch === "$" && next === "(") {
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
    if (ch === "'" || ch === '"') {
      q = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      current += ch;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      current += ch;
      continue;
    }
    if (parenDepth === 0) {
      if (ch === "|" && line[i - 1] === ">") {
        current += ch;
        continue;
      }
      if (ch === "|" && next === "&") {
        push(true);
        i++;
        continue;
      }
      if (ch === "|" && next === "|") {
        push(false);
        i++;
        continue;
      }
      if (ch === "|") {
        push(true);
        continue;
      }
      if (ch === ";") {
        push(false);
        continue;
      }
      if (ch === "&" && next === "&") {
        push(false);
        i++;
        continue;
      }
    }
    current += ch;
  }
  push(false);
  return segments;
}

/** Find matching `)` for an opening `(` at `openIdx`, respecting quotes and nested parens. Returns `-1` if unbalanced. */
export function findBalancedParenEnd(seg: string, openIdx: number): number {
  let depth = 1;
  let q: "'" | '"' | null = null;
  for (let i = openIdx + 1; i < seg.length; i++) {
    const ch = seg[i]!;
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (ch === "\\" && i + 1 < seg.length) {
      i++;
      continue;
    }
    if (ch === "$" && seg[i + 1] === "(") {
      depth++;
      i++;
      continue;
    }
    if (q === '"') {
      if (ch === '"') q = null;
      else if (ch === ")") {
        depth--;
        if (depth === 0) return i;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

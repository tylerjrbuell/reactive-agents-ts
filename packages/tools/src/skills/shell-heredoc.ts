/**
 * Heredoc recognition for shell-execute's input policy.
 *
 * A newline is a command separator in `sh`, so shell-execute collapses every
 * newline to a space (CWE-78 newline injection). A heredoc is the one shape
 * where newlines are data, and collapsing them breaks `cat <<EOF` / `tee f <<EOF`.
 * {@link parseHeredoc} accepts only the narrow, provably-safe form:
 *
 * - exactly one `<<` / `<<-` operator, outside quotes, on the FIRST line;
 * - the first line neither ends in a backslash (line continuation) nor leaves
 *   a quote open;
 * - the terminator line is the LAST line, so no command can follow the body.
 *
 * Anything else is not a heredoc here and stays collapsed to one line.
 * Leaf module: imports nothing.
 */

/** A recognised heredoc: the command line plus the data it feeds on stdin. */
export interface ParsedHeredoc {
  /** The first line: the command that holds the `<<` operator. */
  readonly head: string;
  /** The lines between the operator line and the terminator. */
  readonly body: string;
  /** `true` when the delimiter is quoted (`<<'EOF'`): the body is never expanded. */
  readonly quoted: boolean;
}

/** Character span of one quoted heredoc body (`<<'EOF'` or `<<"EOF"`). */
export interface QuotedHeredocSpan {
  readonly bodyStart: number;
  readonly bodyEnd: number;
  readonly body: string;
}

const OPERATOR = /^<<(-?)[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))/;

/** The single heredoc operator on `head` (outside quotes), or `null` when there is none or several. */
function findOperator(head: string): { dash: boolean; delimiter: string; quoted: boolean } | null {
  let quote: "'" | '"' | null = null;
  let found: { dash: boolean; delimiter: string; quoted: boolean } | null = null;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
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
    if (ch === "<" && head[i + 1] === "<") {
      if (head[i + 2] === "<") return null; // here-string: not a heredoc
      const match = OPERATOR.exec(head.slice(i));
      if (match === null || found !== null) return null; // malformed, or a second heredoc
      found = { dash: match[1] === "-", delimiter: match[2] ?? match[3] ?? match[4]!, quoted: match[4] === undefined };
      i += match[0].length - 1;
    }
  }
  return quote === null ? found : null;
}

/**
 * Parse `text` (newlines already `\n`) as a single trailing heredoc, or return
 * `null` when it is anything else.
 */
export function parseHeredoc(text: string): ParsedHeredoc | null {
  const lines = text.split("\n");
  if (lines.length < 2) return null;
  const head = lines[0]!;
  if (head.endsWith("\\")) return null;
  const op = findOperator(head);
  if (op === null) return null;
  const last = lines[lines.length - 1]!;
  if ((op.dash ? last.replace(/^\t+/, "") : last) !== op.delimiter) return null;
  const bodyLines = lines.slice(1, -1);
  // An earlier terminator line would end the heredoc and run the rest as commands.
  if (bodyLines.some((line) => (op.dash ? line.replace(/^\t+/, "") : line) === op.delimiter)) return null;
  return { head, body: bodyLines.join("\n"), quoted: op.quoted };
}

/**
 * Find every terminated quoted heredoc body (`<<'EOF'` or `<<"EOF"`) anywhere
 * in a multiline command, returning its exact character offsets and text.
 */
export function findQuotedHeredocSpans(text: string): ReadonlyArray<QuotedHeredocSpan> {
  if (!text.includes("<<") || !text.includes("\n")) return [];
  const spans: QuotedHeredocSpan[] = [];
  const lines = text.split("\n");
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineEnd = offset + line.length;
    const nextOffset = lineEnd + 1;
    const op = !line.endsWith("\\") ? findOperator(line) : null;
    if (op === null) {
      offset = nextOffset;
      continue;
    }
    const bodyStart = nextOffset;
    let cur = nextOffset;
    let termIdx = -1;
    let bodyEnd = bodyStart;
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j]!;
      const stripped = op.dash ? candidate.replace(/^\t+/, "") : candidate;
      if (stripped === op.delimiter) {
        termIdx = j;
        bodyEnd = j === i + 1 ? bodyStart : cur - 1;
        cur += candidate.length + 1;
        break;
      }
      cur += candidate.length + 1;
    }
    if (termIdx === -1) {
      offset = nextOffset;
      continue;
    }
    if (op.quoted && bodyEnd >= bodyStart) {
      spans.push({ bodyStart, bodyEnd, body: text.slice(bodyStart, bodyEnd) });
    }
    i = termIdx;
    offset = cur;
  }
  return spans;
}

/**
 * Expansion in an UNQUOTED heredoc body (`$VAR`, `$(...)`, backticks): `sh`
 * performs it there whatever quotes appear in the text. Returns a message, or `null`.
 */
export function heredocBodyExpansion(body: string): string | null {
  return /\$[A-Za-z_{(]|`/.test(body)
    ? "shell variable/command expansion ($…) in an unquoted heredoc body is not supported by shell-execute; quote the delimiter (<<'EOF')"
    : null;
}

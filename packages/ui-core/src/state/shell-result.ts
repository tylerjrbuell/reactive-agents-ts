/**
 * Reads the text the framework renders for a shell command back into its parts.
 *
 * The text is a contract with `renderShellResult` in `@reactive-agents/core`, which this package does
 * not import. `packages/core/tests/fixtures/shell-result-cases.json` pins both sides: core tests the
 * renderer against it, and `tests/shell-result.test.ts` tests this parser against the same file.
 */

/** The parts of a rendered shell result. */
export interface ShellResultParts {
  /** Exit code of the command, or `null` when the text names none (exit 0 with stdout only, or a text whose end was cut). */
  readonly exitCode: number | null;
  /** Standard output, untrimmed. Empty when the command printed none. */
  readonly stdout: string;
  /** Standard error, untrimmed, or `null` when the text has no such section. */
  readonly stderr: string | null;
  /** A remark from the tool, for example that the command timed out, or `null` when there is none. */
  readonly note: string | null;
}

/** The tag that ends the text. No `m` flag: `$` is the end of the text, not of a line. */
const EXIT_TAG_RE = /\n\n\[exit code (-?\d+)\]$/;
const STDERR_MARKER = "[stderr]\n";
const NOTE_MARKER = "[note]\n";
const NO_OUTPUT = "(no output)";

/** Index of the last `marker` that starts the text or follows a blank line, or -1. */
function lastSection(text: string, marker: string): number {
  const at = text.lastIndexOf(`\n\n${marker}`);
  if (at >= 0) return at + 2;
  return text.startsWith(marker) ? 0 : -1;
}

/** The text before a section that starts at `at`, without the blank line that joined the two. */
const before = (text: string, at: number): string => text.slice(0, Math.max(0, at - 2));

/**
 * Split a rendered shell result into stdout, stderr, note and exit code.
 *
 * Pass the text as it arrived: trimming it first can turn the last line of stdout into an exit code.
 * A text that does not end with an `[exit code N]` tag is all stdout. Output that itself contains the
 * section markers can be ambiguous; the last marker wins.
 *
 * @example
 * parseShellResultText("a.txt\n\n[stderr]\nnot found\n\n[exit code 2]");
 * // { exitCode: 2, stdout: "a.txt", stderr: "not found", note: null }
 */
export function parseShellResultText(text: string): ShellResultParts {
  const tag = EXIT_TAG_RE.exec(text);
  if (tag === null) return { exitCode: null, stdout: text, stderr: null, note: null };
  const exitCode = Number(tag[1]);
  let rest = text.slice(0, tag.index);

  const stderrAt = lastSection(rest, STDERR_MARKER);
  const noteAt = lastSection(rest, NOTE_MARKER);
  let note: string | null = null;
  if (noteAt > stderrAt) {
    note = rest.slice(noteAt + NOTE_MARKER.length);
    rest = before(rest, noteAt);
  }
  if (stderrAt >= 0) {
    return { exitCode, stdout: before(rest, stderrAt), stderr: rest.slice(stderrAt + STDERR_MARKER.length), note };
  }
  return { exitCode, stdout: rest === NO_OUTPUT ? "" : rest, stderr: null, note };
}

/** Room kept for one `… (N characters cut)` line. */
const CUT_LINE_CHARS = 40;

/** `text` cut to `max` characters plus a line that says how much is missing. */
const cutSection = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} characters cut)` : text;

/** Whether a tool name (with or without an MCP server prefix) is the framework's shell tool. */
const isShellTool = (toolName: string): boolean => toolName === "shell-execute" || toolName.endsWith("/shell-execute");

/**
 * Shorten a tool result to at most `cap` characters, for a stream or a stored turn.
 *
 * Any result is cut at the end, except a shell result that ends with an exit code tag. There the exit
 * code and stderr come last, so cutting the end makes a failed command read as a successful one. This
 * cuts inside stdout and stderr instead and says so there; stderr gets up to half of the room, or more
 * when stdout is short. The result is still a text {@link parseShellResultText} reads. (A `cap` too
 * small to hold the markers, the note and the tag cuts at the end.)
 */
export function clipToolResultText(toolName: string, text: string, cap: number): string {
  if (text.length <= cap) return text;
  if (!isShellTool(toolName)) return text.slice(0, cap);
  const { exitCode, stdout, stderr, note } = parseShellResultText(text);
  if (exitCode === null) return text.slice(0, cap);
  const err = stderr ?? "";
  // Everything but stdout and stderr stays as it is: the markers, the note and the tag.
  const room = cap - (text.length - stdout.length - err.length) - 2 * CUT_LINE_CHARS;
  if (room <= 0) return text.slice(0, cap);
  const errRoom = Math.max(Math.floor(room / 2), room - stdout.length);
  const outRoom = room - Math.min(err.length, errRoom);
  // stdout starts the text; stderr ends where the note section (when there is one) or the tag starts.
  const tail = `\n\n[exit code ${exitCode}]`.length + (note === null ? 0 : `\n\n${NOTE_MARKER}`.length + note.length);
  const errEnd = text.length - tail;
  const errStart = errEnd - err.length;
  return cutSection(stdout, outRoom) + text.slice(stdout.length, errStart) + cutSection(err, errRoom) + text.slice(errEnd);
}

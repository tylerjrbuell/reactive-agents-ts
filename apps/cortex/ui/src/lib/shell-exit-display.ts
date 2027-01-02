import { parseShellResultText } from "@reactive-agents/ui-core";
import { isOversizeNotice, splitToolName, stripResultWrapper, withCleanResults } from "./tool-result-display.js";

/**
 * Parsed view of a `shell-execute` tool result for chat steps, ReAct rows, and trace cards.
 * Lets UI surfaces render an amber exit-code badge (e.g. `exit 1`, `exit 127`) and collapsible
 * `stderr` instead of a misleading green checkmark on non-zero exits. The parts come from ui-core's
 * `parseShellResultText`; turns stored in an older format (a JSON object) are read here.
 */
export interface ShellResultView {
  readonly exitCode: number;
  readonly nonZero: boolean;
  readonly stdout: string;
  readonly stderr: string;
  /** A remark from the tool, for example that the command timed out. Empty when there is none. */
  readonly note: string;
  readonly badgeLabel: string;
}

const EXIT_CODE_JSON_RE = /"exitCode"\s*:\s*(-?\d+)/;
const STREAM_JSON_RE = /"(?:stdout|output|stderr)"\s*:/;

function isShellExecuteTool(toolName: string): boolean {
  return splitToolName(toolName).tool === "shell-execute";
}

function viewOf(exitCode: number, stdout = "", stderr = "", note = ""): ShellResultView {
  return { exitCode, nonZero: exitCode !== 0, stdout, stderr, note, badgeLabel: `exit ${exitCode}` };
}

/** A rendered shell result, or `null` when the text names no exit code. */
function readRendered(text: string): ShellResultView | null {
  const { exitCode, stdout, stderr, note } = parseShellResultText(text);
  // A preview of a long result has the kernel's wrapper lines inside its stdout section.
  return exitCode === null ? null : viewOf(exitCode, stripResultWrapper(stdout), stderr ?? "", note ?? "");
}

/**
 * The result object older turns stored as JSON. Only a text that is that object counts: a command
 * may print JSON of its own. An object that was cut gives its exit code alone.
 */
function readStoredJson(text: string): ShellResultView | null {
  const json = text.trim();
  if (!json.startsWith("{") || !STREAM_JSON_RE.test(json)) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed === null || typeof parsed !== "object") return null;
    const field = (key: string): unknown => Reflect.get(parsed, key);
    const str = (value: unknown): string => (typeof value === "string" ? value : "");
    const exitCode = field("exitCode");
    if (typeof exitCode !== "number" || !Number.isFinite(exitCode)) return null;
    return viewOf(Math.trunc(exitCode), str(field("stdout") ?? field("output")), str(field("stderr")), str(field("note")));
  } catch {
    const match = EXIT_CODE_JSON_RE.exec(json);
    return match ? viewOf(Number(match[1])) : null;
  }
}

/**
 * Parse a `shell-execute` result string into structured exit code, stdout, stderr and note.
 * Returns `null` for non-shell tools and for results that name no exit code: stdout alone (the
 * command exited 0), or a result whose end was cut.
 */
export function parseShellResult(toolName: string, result: string | undefined): ShellResultView | null {
  if (!isShellExecuteTool(toolName) || !result) return null;
  // The text as it arrived comes first: trimming it can turn a line of stdout into an exit code.
  // `stripResultWrapper` trims, so it only runs for an older preview, where hints follow the exit code.
  // An oversize notice is never an older turn's stored object: the start of a JSON output it shows
  // is the command's own, so no exit code is read from it.
  const clean = stripResultWrapper(result);
  return (
    readRendered(result) ??
    (clean === result ? null : readRendered(clean)) ??
    (isOversizeNotice(result) ? null : readStoredJson(clean))
  );
}

/** True when a shell result was cut at the end, so an exit code or stderr section may be missing from it. */
export function shellExitUnknown(call: { readonly name: string; readonly result?: string; readonly error?: string; readonly resultTruncated?: boolean }): boolean {
  return call.resultTruncated === true && isShellExecuteTool(call.name) && parseShellResult(call.name, call.result ?? call.error) === null;
}

/**
 * A turn's calls for the ReAct loop rows: each result as one plain line, plus the exit code read from
 * the full result (or error for failed shell calls), because the one-line form no longer has the sections that carry it.
 */
export function loopCallsOf<T extends { readonly name: string; readonly result?: string; readonly error?: string }>(calls: readonly T[]): (T & { readonly exitCode?: number })[] {
  return withCleanResults(calls, true).map((line, i) => {
    const exitCode = parseShellResult(line.name, calls[i]?.result ?? calls[i]?.error)?.exitCode;
    return exitCode === undefined ? line : { ...line, exitCode };
  });
}

/** Return the most recent non-zero `shell-execute` result in a list of completed calls, or `null`. */
export function nonZeroShellExitOf(
  calls: readonly { readonly name: string; readonly result?: string; readonly status?: string }[],
): ShellResultView | null {
  let found: ShellResultView | null = null;
  for (const call of calls) {
    if (call.status === "running" || call.status === "failed") continue;
    const parsed = parseShellResult(call.name, call.result);
    if (parsed?.nonZero) found = parsed;
  }
  return found;
}

/** Human-readable line count label for collapsible `stderr` summaries. */
export function stderrSummaryLabel(stderr: string): string {
  const lines = stderr.trimEnd().split("\n").length;
  return `stderr (${lines} ${lines === 1 ? "line" : "lines"})`;
}

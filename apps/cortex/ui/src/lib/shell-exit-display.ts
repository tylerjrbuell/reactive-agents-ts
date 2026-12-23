import { splitToolName, stripResultWrapper } from "./tool-result-display.js";

/**
 * Parsed view of a `shell-execute` tool result for chat steps, ReAct rows, and trace cards.
 * Keeps structured `{ exitCode, stdout, stderr }` handling intact while letting UI surfaces
 * render an amber exit-code badge (e.g. `exit 1`, `exit 127`) and collapsible `stderr`
 * instead of a misleading green checkmark on non-zero exits.
 */
export interface ShellResultView {
  readonly exitCode: number;
  readonly nonZero: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly badgeLabel: string;
}

const EXIT_CODE_JSON_RE = /"exitCode"\s*:\s*(-?\d+)/;
/** Kernel tool-execution tag appended to shell output: `\n\n[exit code N]` (no separator). */
const EXIT_CODE_BRACKET_RE = /\[exit\s+code\s*[:=]?\s*(-?\d+)\s*\]/i;
const EXIT_CODE_TEXT_RE =/\bexit(?:\s+code|Code)?\s*[:=]\s*(-?\d+)/i;

function isShellExecuteTool(toolName: string): boolean {
  return splitToolName(toolName).tool === "shell-execute";
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Parse a `shell-execute` result string into structured exit code, stdout, and stderr.
 * Returns `null` for non-shell tools or results that carry no exit code.
 */
export function parseShellResult(toolName: string, result: string | undefined): ShellResultView | null {
  if (!isShellExecuteTool(toolName) || !result) return null;
  const clean = stripResultWrapper(result);
  const obj = tryParseJsonObject(clean);
  if (obj && typeof obj.exitCode === "number" && Number.isFinite(obj.exitCode)) {
    const exitCode = Math.trunc(obj.exitCode);
    const stdout = typeof obj.stdout === "string" ? obj.stdout : "";
    const stderr = typeof obj.stderr === "string" ? obj.stderr : "";
    return {
      exitCode,
      nonZero: exitCode !== 0,
      stdout,
      stderr,
      badgeLabel: `exit ${exitCode}`,
    };
  }
  const match = EXIT_CODE_JSON_RE.exec(clean) ?? EXIT_CODE_BRACKET_RE.exec(clean) ?? EXIT_CODE_TEXT_RE.exec(clean);
  if (!match) return null;
  const exitCode = Number.parseInt(match[1] ?? "", 10);
  if (!Number.isFinite(exitCode)) return null;
  return {
    exitCode,
    nonZero: exitCode !== 0,
    stdout: "",
    stderr: "",
    badgeLabel: `exit ${exitCode}`,
  };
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

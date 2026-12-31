// File: src/kernel/capabilities/act/shell-observation.ts
//
// The kernel side of the shell result contract (`ShellResult` and
// `renderShellResult`, @reactive-agents/core): reading a tool payload as a
// `ShellResult`, its observation text, and the compressed form of that text.
//
// No marker (`stderr`, `note`, exit code) is written here. Every form goes
// through `renderShellResult`, so a parser reads a compressed observation by
// the same rule as a whole one.
import { renderShellResult, type ShellResult } from "@reactive-agents/core";
import {
  nextToolResultKey,
  previewPlainText,
  truncateForDisplay,
  type CompressResult,
} from "../attend/tool-formatting.js";

const textField = (payload: object, key: string): string | undefined => {
  const value: unknown = Reflect.get(payload, key);
  return typeof value === "string" ? value : undefined;
};

const parsePayload = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

/**
 * `value` (a tool payload, or its JSON string) as a `ShellResult`, or
 * `undefined` when it has no numeric `exitCode`: a refusal, a cancelled call or
 * a background start, where no process outcome exists. Also `undefined` without
 * an `output` field: rendering such a payload would say "(no output)" and hide
 * what it holds. A missing `stderr` reads as empty.
 */
export function asShellResult(value: unknown): ShellResult | undefined {
  const payload = parsePayload(value);
  if (typeof payload !== "object" || payload === null) return undefined;
  const exitCode: unknown = Reflect.get(payload, "exitCode");
  if (typeof exitCode !== "number") return undefined;
  const fullOutput = textField(payload, "fullOutput");
  const output = textField(payload, "output") ?? fullOutput;
  if (output === undefined) return undefined;
  const fullStderr = textField(payload, "fullStderr");
  const note = textField(payload, "note");
  return {
    output,
    stderr: textField(payload, "stderr") ?? "",
    exitCode,
    truncated: Reflect.get(payload, "truncated") === true,
    ...(fullOutput !== undefined ? { fullOutput } : {}),
    ...(fullStderr !== undefined ? { fullStderr } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

/**
 * True when a shell-execute payload explicitly reports `success: false`
 * (e.g. exit code >= 2 or exit code 1 with stderr and empty stdout).
 * Accepts the raw object or its JSON string so both handler-wrapped and
 * pre-serialized results surface as `exec.success === false`.
 */
export function shellResultFailed(toolName: string, value: unknown): boolean {
  if (toolName !== "shell-execute") return false;
  const payload = parsePayload(value);
  return typeof payload === "object" && payload !== null && Reflect.get(payload, "success") === false;
}

/**
 * The observation text of a shell-execute payload. A payload without an exit
 * code gives its only non-blank stream (a custom shell tool may report no exit
 * code), else `undefined`: the caller then shows the payload as it is.
 */
export function shellObservationText(payload: object): string | undefined {
  const shell = asShellResult(payload);
  if (shell !== undefined) return renderShellResult(shell);
  if (typeof Reflect.get(payload, "exitCode") === "number") return undefined;
  const streams = [
    textField(payload, "fullOutput") ?? textField(payload, "output"),
    textField(payload, "fullStderr") ?? textField(payload, "stderr"),
  ].filter((s): s is string => s !== undefined && s.trim().length > 0);
  return streams.length === 1 ? streams[0] : undefined;
}

/** Characters kept free for the preview header, the omission markers and the "preview only" line. */
const PREVIEW_LINES_RESERVE = 320;
/** Smallest share a cut stream gets, however small the budget is. */
const MIN_STREAM_CHARS = 40;

/**
 * Compress an over-budget shell observation per stream, so that the stderr
 * section, the note and the exit code survive. `undefined` when `content` fits,
 * is not the rendered text of `raw`, or is stdout alone: the ordinary compressor
 * handles those (and keeps its structured previews of JSON output).
 *
 * `stored.value` is the whole rendered text. `content` holds the header and
 * stdout only; `finish` adds the other sections after the caller's own lines.
 * The finished text stays within `budget` at every tier's budget: local and mid
 * tiers replace a longer observation with extracted facts (`tool-observe.ts`),
 * which drops the exit code.
 */
export function compressShellObservation(
  raw: unknown,
  content: string,
  toolName: string,
  budget: number,
  previewItems: number,
  scratchpad?: ReadonlyMap<string, string>,
): CompressResult | undefined {
  if (content.length <= budget) return undefined;
  const shell = asShellResult(raw);
  if (shell === undefined || renderShellResult(shell) !== content) return undefined;
  const stdout = shell.fullOutput ?? shell.output;
  const stderr = shell.fullStderr ?? shell.stderr;
  if (content === stdout) return undefined;
  // Only the note and the exit code: nothing to cut.
  if (stdout.trim().length === 0 && stderr.trim().length === 0) return { content };

  const sections = (output: string, err: string): string =>
    renderShellResult({
      output,
      stderr: err,
      exitCode: shell.exitCode,
      truncated: true,
      ...(shell.note !== undefined ? { note: shell.note } : {}),
    });
  const room = Math.max(2 * MIN_STREAM_CHARS, budget - PREVIEW_LINES_RESERVE - sections("-", "-").length);
  // A short stream stays whole and leaves its slack to the other one.
  const stderrRoom = Math.min(stderr.length, Math.max(room - stdout.length, Math.floor(room / 2)));
  const stdoutRoom = room - stderrRoom;

  const key = nextToolResultKey(scratchpad);
  const cut =
    stdout.length > stdoutRoom ? previewPlainText(stdout, toolName, key, previewItems, stdoutRoom) : undefined;
  // Head and tail: a test runner prints its summary last, a compiler its first error first.
  const shownStderr = truncateForDisplay(stderr, stderrRoom);
  return {
    content: cut?.content ?? `[STORED: ${key} | ${toolName}]\n${stdout}`,
    stored: { key, value: content },
    continuation: cut?.continuation ?? `recall("${key}", full: true)`,
    finish: (head) => sections(head, shownStderr),
  };
}

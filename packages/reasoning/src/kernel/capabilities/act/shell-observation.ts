// File: src/kernel/capabilities/act/shell-observation.ts
//
// The kernel side of the shell result contract (`ShellResult` and
// `renderShellResult`, @reactive-agents/core): reading a tool payload as a
// `ShellResult`, its observation text, and the notice for an oversize one.
//
// No marker (`stderr`, `note`, exit code) is written here. Every form goes
// through `renderShellResult`, so a parser reads a notice by the same rule as a
// whole observation.
import { renderShellResult, type ShellResult } from "@reactive-agents/core";
import { truncateForDisplay } from "../attend/tool-formatting.js";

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

/**
 * The text that stands in for an oversize result: `notice`, or the head and
 * tail of the result when there is none. A shell observation also keeps its
 * stderr section, note and exit code, which the model needs to judge the
 * command. Stderr keeps its head and tail: a test runner prints its summary
 * last, a compiler its first error first.
 */
export function oversizeStandIn(raw: unknown, content: string, notice: string | undefined, budget: number): string {
  const shell = asShellResult(raw);
  const stdout = shell?.fullOutput ?? shell?.output ?? content;
  if (shell === undefined || content === stdout || renderShellResult(shell) !== content) {
    return notice ?? truncateForDisplay(content, budget);
  }
  return renderShellResult({
    output: notice ?? truncateForDisplay(stdout, Math.floor(budget / 3)),
    stderr: truncateForDisplay(shell.fullStderr ?? shell.stderr, Math.floor(budget / 2)),
    exitCode: shell.exitCode,
    truncated: true,
    ...(shell.note !== undefined ? { note: shell.note } : {}),
  });
}

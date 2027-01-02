import { redactSecrets } from "./run-error.js";

/**
 * Display-side cleanup of a tool call's result and arguments for the transcript.
 *
 * The kernel hands the model a compressed observation wrapped in scaffolding
 * (`[<tool> result — compressed preview]`, `[STORED: <key> | <tool>]`, recall hints), and since
 * 0.25 a three-line notice in place of a result too large to show. Some
 * paths put that text on the turn's tool call, so it leaks into the iteration card. The
 * wrapper is for the model, never the person: this module removes it at the render
 * boundary. Pure; the full payload (minus the wrapper) is kept for the expanded view.
 */

/** The header line the kernel puts before a compressed result: either wording. */
const HEADER_RE = /^\s*\[(?:[^\]\n]+ result — compressed preview|STORED:[^\]\n]*)\]\s*\n?/;
/** The `Type: Array(n) | Schema: ...` line of a compressed array preview. */
const TYPE_LINE_RE = /^Type: [^\n]*\| Schema: [^\n]*\n?/;
/** Trailing recall / coverage hints the kernel appends. */
const HINT_RES: readonly RegExp[] = [
  /\s*— (?:full (?:text|data|object) is stored|use recall|call recall)[^\n]*/g,
  /\s*Use (?:segmented )?recall\([^\n]*/g,
  /\s*✓ Preview (?:covers|includes)[^\n]*/g,
  /\s*\.{3}\d+ more(?: lines)?\s*$/g,
  // Last, so a `...N more lines` before this line stays: it tells the reader the output was cut.
  /\s*\[preview only; full result stored as [^\n]*/g,
];

/**
 * The first line of the notice the kernel gives in place of a result too large to show since 0.25
 * (`oversizeNotice`, packages/reasoning/src/kernel/capabilities/attend/tool-formatting.ts). Anchored
 * to the start: output that quotes a notice is not one. Group 1 is the result's size in bytes.
 */
const NOTICE_RE = /^\[[^\n]+ result: (\d+) bytes, too large to show here \(preview only\)\. Saved in full as [^\n]+\.\]/;
/** The notice's last line, which carries the start of the result; the head runs to the end of the line. */
const NOTICE_HEAD_RE = /\nIt starts: ([^\n]*)/;

/** True when a tool result is the kernel's oversize notice (a stand-in, not the tool's output). */
export function isOversizeNotice(text: string): boolean {
  return NOTICE_RE.test(text);
}

/**
 * An oversize notice as the start of the result and its full size: `It starts: ab` of a 9001-byte
 * result reads `ab… (9,001 bytes in full)`. The size line, where the result is saved and the read
 * call are for the model. What follows the notice (a shell result's stderr and exit code) stays.
 * The head is kept as it is: it is the tool's output, so a `recall(` inside it is not a kernel hint.
 */
function noticeForDisplay(text: string, bytes: string): string {
  const head = NOTICE_HEAD_RE.exec(text);
  const start = head?.[1]?.trim() ?? "";
  const rest = head ? text.slice(head.index + head[0].length) : "";
  const size = `(${Number(bytes).toLocaleString("en-US")} bytes in full)`;
  return `${start}${start.endsWith("…") ? " " : "… "}${size}${rest}`.trim();
}

/** A tool result without the kernel's wrapper. Text with no wrapper is returned unchanged. */
export function stripResultWrapper(text: string): string {
  const notice = NOTICE_RE.exec(text);
  if (notice) return noticeForDisplay(text, notice[1] ?? "0");
  if (!HEADER_RE.test(text)) return text;
  let out = text.replace(HEADER_RE, "").replace(TYPE_LINE_RE, "");
  for (const re of HINT_RES) out = out.replace(re, "");
  return out.trim();
}

/**
 * A result as one collapsed-row line: wrapper gone, markdown markers (`#` headings, list and
 * quote bullets, emphasis, backticks) dropped, whitespace flattened, capped with an ellipsis.
 * An underscore inside a word (`search_docs`, `OUT_1`) is part of a name, not emphasis, and stays.
 */
export function resultLine(text: string, max = 140): string {
  const flat = stripResultWrapper(text)
    .split("\n")
    .map((l) =>
      l
        .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)/, "")
        .replace(/[*`]{1,3}|(?<![A-Za-z0-9])_{1,3}|_{1,3}(?![A-Za-z0-9])/g, ""),
    )
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Splits an MCP-prefixed tool name (`server/tool`) into the muted prefix and the name. */
export function splitToolName(name: string): { readonly server?: string; readonly tool: string } {
  const i = name.lastIndexOf("/");
  return i > 0 && i < name.length - 1 ? { server: name.slice(0, i), tool: name.slice(i + 1) } : { tool: name };
}

/** The shape of a tool call the transcript maps over (a turn's tool call satisfies it). */
interface ResultCarrier {
  readonly result?: string;
}

/**
 * The same calls with each `result` stripped of the kernel wrapper. With `flatten`, each result
 * also becomes one plain line (for the loop rows, which show summaries). Other fields pass through.
 */
export function withCleanResults<T extends ResultCarrier>(calls: readonly T[], flatten = false): T[] {
  return calls.map((c) =>
    c.result === undefined ? c : { ...c, result: flatten ? resultLine(c.result, 400) : stripResultWrapper(c.result) },
  );
}

/**
 * Tool arguments for a collapsed row: `key=value` pairs (secrets redacted by `redact`), never raw
 * JSON braces. `redact` is the host's secret scrubber (`previewArgs`' own).
 */
export function argsLine(args: unknown, redact: (text: string) => string, max = 80): string {
  if (args === undefined || args === null) return "";
  let text: string;
  if (typeof args === "object" && !Array.isArray(args)) {
    text = Object.entries(args as Record<string, unknown>)
      .map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v) ?? String(v)}`)
      .join(", ");
  } else text = typeof args === "string" ? args : JSON.stringify(args) ?? "";
  const safe = redact(text);
  return safe.length > max ? `${safe.slice(0, max - 1)}…` : safe;
}

/** Collapsed-row arguments with secrets redacted: `argsLine` over the host's `redactSecrets`. */
export const loopArgs = (args: unknown): string => argsLine(args, redactSecrets);

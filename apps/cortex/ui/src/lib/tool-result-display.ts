import { redactSecrets } from "./run-error.js";

/**
 * Display-side cleanup of a tool call's result and arguments for the transcript.
 *
 * The kernel hands the model a compressed observation wrapped in scaffolding
 * (`[<tool> result — compressed preview]`, `[STORED: <key> | <tool>]`, recall hints). Some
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

/** A tool result without the kernel's wrapper. Text with no wrapper is returned unchanged. */
export function stripResultWrapper(text: string): string {
  if (!HEADER_RE.test(text)) return text;
  let out = text.replace(HEADER_RE, "").replace(TYPE_LINE_RE, "");
  for (const re of HINT_RES) out = out.replace(re, "");
  return out.trim();
}

/**
 * A result as one collapsed-row line: wrapper gone, markdown markers (`#` headings, list and
 * quote bullets, emphasis, backticks) dropped, whitespace flattened, capped with an ellipsis.
 */
export function resultLine(text: string, max = 140): string {
  const flat = stripResultWrapper(text)
    .split("\n")
    .map((l) => l.replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)/, "").replace(/[*_`]{1,3}/g, ""))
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

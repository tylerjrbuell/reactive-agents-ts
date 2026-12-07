/**
 * file-read line numbers and ranges (GitHub #308).
 *
 * A model that counts lines in a raw read gets them wrong (cited 10/15 for
 * bugs at 14/21), and a host that anchors inline comments to those lines
 * posts them in the wrong place. The read therefore returns `cat -n` style
 * numbered lines by default, and `offset`/`limit` serve one range of a big
 * file instead of all of it. Numbers are display only: `file-edit` matches on
 * the text, never on a number.
 *
 * Pure helpers; the handler in ./file-operations.ts owns the I/O.
 */

import { Data } from "effect";

/** A read range the model gave that cannot be served; the message says how to fix it. */
export class ReadRangeError extends Data.TaggedError("ReadRangeError")<{ readonly message: string }> {}

/** Models name the range start/end this way; each maps to offset/limit. */
const START_ALIASES = ["start_line", "startLine", "line_start", "from_line"] as const;
const END_ALIASES = ["end_line", "endLine", "line_end", "to_line"] as const;

/** A validated read range: 1-based `offset`, and a line `limit` when given. */
export interface ReadRange {
  readonly offset?: number;
  readonly limit?: number;
  /** Alias healing performed, in plain words (empty when none). */
  readonly notes: readonly string[];
}

/** Whether the model asked for line numbers (default yes; `false`/"false" turns them off). */
export function wantsLineNumbers(raw: unknown): boolean {
  return !(raw === false || (typeof raw === "string" && raw.trim().toLowerCase() === "false"));
}

function positiveInt(name: string, raw: unknown): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1) {
    throw new ReadRangeError({
      message: `${name} must be a positive whole number (lines are numbered from 1); got ${JSON.stringify(raw)}`,
    });
  }
  return n;
}

function firstPresent(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  return keys.find((k) => args[k] !== undefined && args[k] !== null && args[k] !== "");
}

/**
 * Read `offset`/`limit` from the call, healing `start_line`/`end_line` (an
 * inclusive end) into them. An explicit `offset`/`limit` wins over an alias.
 * Throws a corrective message for a value that is not a positive integer.
 */
export function parseReadRange(args: Record<string, unknown>): ReadRange {
  const notes: string[] = [];
  let offset = args.offset !== undefined && args.offset !== null && args.offset !== "" ? positiveInt("offset", args.offset) : undefined;
  let limit = args.limit !== undefined && args.limit !== null && args.limit !== "" ? positiveInt("limit", args.limit) : undefined;

  const startKey = firstPresent(args, START_ALIASES);
  const endKey = firstPresent(args, END_ALIASES);
  if (startKey !== undefined && offset === undefined) {
    offset = positiveInt(startKey, args[startKey]);
    notes.push(`"${startKey}" is not a file-read parameter; read it as offset=${offset}`);
  }
  if (endKey !== undefined && limit === undefined) {
    const end = positiveInt(endKey, args[endKey]);
    const first = offset ?? 1;
    if (end < first) {
      throw new ReadRangeError({ message: `${endKey} (${end}) is before the first line to read (${first})` });
    }
    limit = end - first + 1;
    notes.push(`"${endKey}" is not a file-read parameter; read it as limit=${limit} (last line ${end}, inclusive)`);
  }
  return { ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}), notes };
}

/** Split into lines; one trailing newline does not add an empty last line. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** `cat -n` format: line number right-aligned to 6, a tab, then the text. */
export function numberLines(lines: readonly string[], firstLine: number): string {
  return lines.map((l, i) => `${String(firstLine + i).padStart(6)}\t${l}`).join("\n");
}

/** The result of serving a range of a file. */
export interface RangeServed {
  readonly content: string;
  /** First and last line served (1-based, inclusive); `0`/`0` when nothing was served. */
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  /** True when the file has lines after `endLine`. */
  readonly continues: boolean;
  /** The `offset` that reads the next lines; absent when the file ends here. */
  readonly nextOffset?: number;
  readonly note?: string;
}

/** Serve `range` of `text`, numbered unless `lineNumbers` is false. */
export function serveRange(text: string, range: ReadRange, lineNumbers: boolean): RangeServed {
  const lines = splitLines(text);
  const totalLines = lines.length;
  const start = range.offset ?? 1;
  if (start > totalLines) {
    return {
      content: "",
      startLine: 0,
      endLine: 0,
      totalLines,
      continues: false,
      note: `offset ${start} is past the end of the file (${totalLines} line${totalLines === 1 ? "" : "s"})`,
    };
  }
  const end = Math.min(totalLines, range.limit !== undefined ? start + range.limit - 1 : totalLines);
  const slice = lines.slice(start - 1, end);
  const continues = end < totalLines;
  return {
    content: lineNumbers ? numberLines(slice, start) : slice.join("\n"),
    startLine: start,
    endLine: end,
    totalLines,
    continues,
    ...(continues ? { nextOffset: end + 1 } : {}),
  };
}

import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ObservationSpillTrace } from "./trace.js";

/** Where a run's spilled observations go: `<baseDir>/.rax/runs/<runId>/obs/<seq>.txt`. */
export interface SpillTarget {
  readonly runId: string;
  readonly baseDir: string;
}

export interface SpillRequest {
  /** The full text of the aged tool result. */
  readonly raw: string;
  readonly toolName: string;
  /** Zero-based index of the result among executed tool results in thread order. */
  readonly obsSeq: number;
  /** Header text naming the tool, size and result ref (plus the recall pointer when callable). */
  readonly header: string;
  /** Code points kept at each end of the preview. */
  readonly previewChars: number;
  /** Absent (no run id) or unusable: the preview carries no path claim. */
  readonly target?: SpillTarget;
}

export interface SpillOutcome {
  /** The replacement text for the inline copy. */
  readonly content: string;
  /** Set only when the file exists on disk with the full text. */
  readonly spill?: ObservationSpillTrace;
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** End index (exclusive) of the first `n` code points; a surrogate pair is never split. */
const headEnd = (text: string, n: number): number => {
  let i = 0;
  for (let cp = 0; i < text.length && cp < n; cp++) i += isHighSurrogate(text.charCodeAt(i)) ? 2 : 1;
  return Math.min(i, text.length);
};

/** Start index of the last `n` code points; a surrogate pair is never split. */
const tailStart = (text: string, n: number): number => {
  let i = text.length;
  for (let cp = 0; i > 0 && cp < n; cp++) {
    i--;
    if (i > 0 && isLowSurrogate(text.charCodeAt(i)) && isHighSurrogate(text.charCodeAt(i - 1))) i--;
  }
  return i;
};

/**
 * The first and last `previewChars` code points of `text`, cut back to a line
 * boundary when one sits in the outer half of the slice. Pure and deterministic.
 * Text short enough that the two slices meet comes back whole (`elided` 0).
 */
export function headTailPreview(
  text: string,
  previewChars: number,
): { readonly head: string; readonly tail: string; readonly elided: number } {
  let h = headEnd(text, previewChars);
  let t = tailStart(text, previewChars);
  if (h >= t) return { head: text, tail: "", elided: 0 };
  const nl = text.lastIndexOf("\n", h - 1);
  if (nl >= h / 2) h = nl + 1;
  const tailNl = text.indexOf("\n", t);
  if (tailNl !== -1 && tailNl < t + (text.length - t) / 2) t = tailNl + 1;
  if (h >= t) return { head: text, tail: "", elided: 0 };
  return { head: text.slice(0, h), tail: text.slice(t), elided: t - h };
}

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

/** Repo-relative path of one spilled observation. Undefined when the run id is not a safe path segment. */
export function spillRelativePath(runId: string, obsSeq: number): string | undefined {
  if (!SAFE_SEGMENT.test(runId) || runId === "." || runId === "..") return undefined;
  return `.rax/runs/${runId}/obs/${obsSeq}.txt`;
}

/** Write `raw` once (mkdir -p; skip when a file of the same size is there). False on any I/O failure. */
function writeSpillFile(absPath: string, raw: string, bytes: number): boolean {
  try {
    if (existsSync(absPath) && statSync(absPath).size === bytes) return true;
    mkdirSync(join(absPath, ".."), { recursive: true });
    writeFileSync(absPath, raw, "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * Replace an aged observation by a head+tail preview and, when a run id and a
 * writable base directory exist, write the full text to disk so it can be
 * restored. Never throws. The preview claims a path only after the file is
 * known to exist; on no run id or an I/O failure it says the text was not stored.
 */
export function spillObservation(req: SpillRequest): SpillOutcome {
  const { raw, toolName, obsSeq, header, previewChars, target } = req;
  const chars = Array.from(raw).length;
  const bytes = Buffer.byteLength(raw, "utf8");
  const { head, tail, elided } = headTailPreview(raw, previewChars);
  const body = elided === 0 ? head : `${head}\n[... ${elided} chars elided ...]\n${tail}`;

  const rel = target !== undefined ? spillRelativePath(target.runId, obsSeq) : undefined;
  const written = target !== undefined && rel !== undefined && writeSpillFile(join(target.baseDir, rel), raw, bytes);
  if (!written || rel === undefined) {
    return { content: `${header}\n${body}\n[not stored: ${chars} chars / ${bytes} bytes]` };
  }
  return {
    content: `${header}\n${body}\nrestore: ${rel}; ${chars} chars / ${bytes} bytes`,
    spill: { obsSeq, toolName, path: rel, bytes, chars, previewChars },
  };
}

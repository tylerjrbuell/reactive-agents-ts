import {
  resolveRunSpillPath,
  runSpillRelativePath,
  writeRunSpillFile,
} from "@reactive-agents/tools";
import { renderRecallHint } from "./ref-grammar.js";
import type { ObservationSpillTrace } from "./trace.js";
import { formatJsonDatasetHint } from "../kernel/capabilities/act/compressed-preview-footer.js";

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
  /** Recallable storage key for this observation, when available. */
  readonly recallKey?: string;
  /** True when `recall` is on the model's callable tool surface this turn. */
  readonly recallCallable?: boolean;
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

/** Repo-relative path of one spilled observation. Undefined when the run id is not a safe path segment. */
export function spillRelativePath(runId: string, obsSeq: number): string | undefined {
  return runSpillRelativePath(runId, obsSeq);
}

/**
 * Replace an aged observation by a head+tail preview and, when a run id and a
 * writable base directory exist, write the full text to disk so it can be
 * restored. Never throws. The preview claims a path only after the file is
 * known to exist; on no run id or an I/O failure it says the text was not stored.
 */
export function spillObservation(req: SpillRequest): SpillOutcome {
  const { raw, toolName, obsSeq, header, previewChars, target, recallKey, recallCallable } = req;
  const chars = Array.from(raw).length;
  const bytes = Buffer.byteLength(raw, "utf8");
  const { head, tail, elided } = headTailPreview(raw, previewChars);
  const body = elided === 0 ? head : `${head}\n[... ${elided} chars elided ...]\n${tail}`;
  const queryHint =
    recallKey !== undefined && recallCallable === true
      ? renderRecallHint(recallKey, "query")
      : undefined;
  const jsonHint =
    recallKey !== undefined && recallCallable === true
      ? formatJsonDatasetHint(raw, recallKey)
      : undefined;
  const jsonSuffix = jsonHint !== undefined ? `\n${jsonHint}` : "";
  const banner =
    recallKey !== undefined
      ? `TRUNCATED PREVIEW — do NOT guess missing values; full output stored under key "${recallKey}"`
      : "TRUNCATED PREVIEW — do NOT guess missing values";

  const rel = target !== undefined ? runSpillRelativePath(target.runId, obsSeq) : undefined;
  const absPath = target !== undefined ? resolveRunSpillPath(target.runId, obsSeq, target.baseDir) : undefined;
  const written =
    target !== undefined && rel !== undefined && absPath !== undefined
      ? writeRunSpillFile(target.runId, obsSeq, raw, { baseDir: target.baseDir, skipIfSameSize: true })
      : undefined;
  if (written === undefined) {
    const inspect = queryHint !== undefined ? `; inspect via ${queryHint}` : "";
    return {
      content: `${header}\n${body}\n[not stored: ${chars} chars / ${bytes} bytes — ${banner}; do NOT fabricate unseen values${inspect}]${jsonSuffix}`,
    };
  }
  const inspect =
    queryHint !== undefined
      ? `inspect via ${queryHint} or read ${written.relPath}`
      : `read ${written.relPath}`;
  return {
    content:
      `${header}\n${body}\nrestore: ${written.relPath}; ${chars} chars / ${written.bytes} bytes\n` +
      `[${banner}; do NOT fabricate unseen values; ${inspect}]${jsonSuffix}`,
    spill: { obsSeq, toolName, path: written.relPath, bytes: written.bytes, chars, previewChars },
  };
}

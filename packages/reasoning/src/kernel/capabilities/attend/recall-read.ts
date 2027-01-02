// File: src/kernel/capabilities/attend/recall-read.ts
/**
 * A `recall(key, full: true)` read is the model asking for stored evidence in
 * full. Cortex trace 01M7TERZAVP2RS489WEBJ3HY7H (2048-token window): the read
 * came back as a 324-char "[recall result — compressed preview]" (the recall
 * JSON compressed like any tool result and re-stored as a new
 * `_tool_result_N`), the duplicate guard replayed that preview, and the model
 * spent 36 recall calls and the run's budget never seeing the content.
 *
 * This module shapes a full recall read instead of compressing it:
 * - the content fits the remaining context: it is returned in full, as plain
 *   text under a one-line header (no JSON escaping, never re-stored);
 * - it does not fit: the header says so (total size, how much fits) and shows
 *   the first section, then names the call that reads the next section
 *   (`recall(key, full: true, start: N)`). The kernel reads `start` from the
 *   model's own call. The tool advertises `start` (and its other section
 *   params) since 2026-11-19, so the handler also sees it and answers with its
 *   own previewLength `mode: "chars"` section; this shaped read replaces that.
 *
 * The content comes from the run's scratchpad (the stored value is complete,
 * past the tool's own `fullReturnCapChars`), else from the tool result's
 * `content` field when the result is a whole-value read (a `mode` section
 * record is left as is). Pure: no I/O beyond `resolveScratchpadValue`.
 */
import {
  DEFAULT_RECALL_FULL_RETURN_CAP_CHARS,
  RECALL_REF_PATTERN,
  healRecallArgs,
  resolveScratchpadValue,
} from "@reactive-agents/tools";

/** Rough chars-per-token ratio used to turn a token window into a char budget. */
const CHARS_PER_TOKEN = 4;
/** Share of the window kept for the system prompt and the model's reply. */
const RESERVED_WINDOW_SHARE = 0.25;
/** Window assumed when the profile carries none (matches the tier profiles' 32K floor). */
const DEFAULT_WINDOW_TOKENS = 32_768;
/** Hard per-read chunk ceiling (matches recall tool's fullReturnCapChars). */
export const MAX_RECALL_CHUNK_CHARS = DEFAULT_RECALL_FULL_RETURN_CAP_CHARS;
/** Maximum share of remaining context a single recall chunk may consume. */
export const RECALL_HEADROOM_SHARE = 0.5;
/**
 * Smallest section a read returns when almost nothing fits, so a read always
 * makes progress. The header still states the true fit.
 */
export const MIN_RECALL_SECTION_CHARS = 1000;

/** A full (or sectioned) recall read: `recall({"key": ..., "full": true[, "start": N, "maxChars": M]})`. */
export interface RecallReadRequest {
  readonly key: string;
  readonly start: number;
  readonly maxChars?: number;
}

/**
 * The read request when `args` is a full or sectioned recall READ (a key or
 * healed alias/content-as-key with read flags, no in-entry `query` or
 * line/array slicing), else undefined. Pure.
 */
export function recallReadRequest(
  args: unknown,
  scratchpad?: ReadonlyMap<string, string>,
): RecallReadRequest | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const a = healRecallArgs(args as Record<string, unknown>);
  if (typeof a.query === "string" && a.query.length > 0) return undefined;
  if (a.lineStart !== undefined || a.arrayStart !== undefined) return undefined;
  const start = typeof a.start === "number" && Number.isFinite(a.start) ? Math.max(0, Math.floor(a.start)) : undefined;
  const maxChars =
    typeof a.maxChars === "number" && Number.isFinite(a.maxChars) && a.maxChars > 0
      ? Math.floor(a.maxChars)
      : undefined;
  const full = a.full === true || a.full === "true";
  const hasReadFlag = full || start !== undefined || maxChars !== undefined;
  if (!hasReadFlag) return undefined;

  if (typeof a.key === "string" && a.key.length > 0) {
    return { key: a.key, start: start ?? 0, ...(maxChars !== undefined ? { maxChars } : {}) };
  }
  if (
    typeof a.content === "string" &&
    a.content.length > 0 &&
    (scratchpad?.has(a.content) || RECALL_REF_PATTERN.test(a.content))
  ) {
    return { key: a.content, start: start ?? 0, ...(maxChars !== undefined ? { maxChars } : {}) };
  }
  return undefined;
}

/**
 * Characters the conversation already holds: string message content, other
 * content serialized. An estimate (the projection may compact older turns),
 * so it errs toward less room, never more. Pure.
 */
export function conversationChars(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const m of messages as readonly unknown[]) {
    const content = typeof m === "object" && m !== null ? (m as { content?: unknown }).content : undefined;
    if (typeof content === "string") total += content.length;
    else if (content !== undefined) total += JSON.stringify(content)?.length ?? 0;
  }
  return total;
}

/**
 * Current context utilization in chars for bounding a recall read.
 * Prefers the actual projected prompt utilization (`meta.lastProjectedContextChars`,
 * post observation-masking and compaction) over cumulative unmasked `state.messages`
 * so masked/compacted history does not starve recall headroom. Pure.
 */
export function resolveRecallUsedChars(state: unknown): number {
  if (typeof state !== "object" || state === null) return 0;
  const s = state as { meta?: { lastProjectedContextChars?: unknown }; messages?: unknown };
  const projected = s.meta?.lastProjectedContextChars;
  if (typeof projected === "number" && Number.isFinite(projected) && projected >= 0) {
    return projected;
  }
  return conversationChars(s.messages);
}

/**
 * True when a `recall` tool response is already sized by `shapeRecallRead` or
 * by the recall tool's bounded read modes (`chars`, `lines`, `array`,
 * `in-entry-search`, or bounded `found: true` payload within the recall chunk
 * ceiling). Generic tool-result clipping must never re-truncate these below
 * the `showing chars a-b` range they report. Pure.
 */
export function isAlreadySizedRecallResponse(content: string): boolean {
  if (content.startsWith('[recall "')) return true;
  if (content.length > MAX_RECALL_CHUNK_CHARS + 1024) return false;
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null) return false;
    const rec = parsed as Record<string, unknown>;
    if (
      rec.mode === "chars" ||
      rec.mode === "lines" ||
      rec.mode === "array" ||
      rec.mode === "in-entry-search"
    ) {
      return true;
    }
    return rec.found === true && typeof rec.content === "string";
  } catch {
    return false;
  }
}

/**
 * Characters still free in the context window: the window (chars) minus the
 * reserved share (system prompt + reply) minus what the conversation holds.
 * Never negative. Pure.
 */
export function remainingContextChars(windowTokens: number | undefined, usedChars: number): number {
  const window = windowTokens !== undefined && windowTokens > 0 ? windowTokens : DEFAULT_WINDOW_TOKENS;
  const free = Math.floor(window * CHARS_PER_TOKEN * (1 - RESERVED_WINDOW_SHARE)) - Math.max(0, usedChars);
  return Math.max(0, free);
}

/** The stored text a read returns: the scratchpad's complete value, else the tool result's `content`. */
function readSource(key: string, toolResult: string, scratchpad?: ReadonlyMap<string, string>): string | undefined {
  const stored = scratchpad?.get(key);
  if (typeof stored === "string") return resolveScratchpadValue(stored);
  try {
    const parsed: unknown = JSON.parse(toolResult);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      // A `mode` record (chars/lines/array) holds one section, not the value:
      // slicing it again at `start` would misreport the size. It stands as is.
      if (record.mode !== undefined) return undefined;
      if (typeof record.content === "string") return record.content;
    }
  } catch {
    // Not JSON: the tool result is no recall read record.
  }
  return undefined;
}

/**
 * The text a full recall read returns to the model, or undefined when `args`
 * is not a full/sectioned read or the key holds nothing (the ordinary tool
 * result then stands, e.g. `{ found: false }`). Pure.
 */
export function shapeRecallRead(args: {
  readonly toolArgs: unknown;
  /** The recall tool's stringified result. */
  readonly toolResult: string;
  readonly scratchpad?: ReadonlyMap<string, string>;
  /** The run's effective context window, in tokens. */
  readonly windowTokens?: number;
  /** Characters the conversation already holds ({@link conversationChars}). */
  readonly usedChars?: number;
}): string | undefined {
  const request = recallReadRequest(args.toolArgs, args.scratchpad);
  if (request === undefined) return undefined;
  const text = readSource(request.key, args.toolResult, args.scratchpad);
  if (text === undefined) return undefined;
  const { key, start } = request;
  const total = text.length;
  if (start >= total) {
    return `[recall "${key}": ${total} chars; start ${start} is past the end. Nothing more to read.]`;
  }
  const rest = total - start;
  const fits = remainingContextChars(args.windowTokens, args.usedChars ?? 0);
  const headroomBudget = Math.max(MIN_RECALL_SECTION_CHARS, Math.floor(fits * RECALL_HEADROOM_SHARE));
  const cap = Math.min(MAX_RECALL_CHUNK_CHARS, headroomBudget, request.maxChars ?? MAX_RECALL_CHUNK_CHARS);
  if (rest <= cap) {
    const range = start === 0 ? `full content, ${total} chars` : `chars ${start}-${total} of ${total} (the rest of it)`;
    return `[recall "${key}": ${range}]\n${text.slice(start)}`;
  }
  const end = start + cap;
  return (
    `[recall "${key}": ${total} chars; showing chars ${start}-${end} of ${total} ` +
    `(${fits} chars fit in remaining context; capped at ${cap} to preserve headroom). ` +
    `Next chunk: recall({"key": "${key}", "start": ${end}, "maxChars": ${cap}}) ` +
    `or search with recall({"key": "${key}", "query": "<keywords>"}).]\n${text.slice(start, end)}`
  );
}

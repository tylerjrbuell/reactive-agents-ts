/**
 * kernel/capabilities/attend/structured-envelope.ts — Pure unwrapping and
 * bounded-read pass-through for structured file/search tool envelopes
 * (`file-read`, `grep`, `list-directory`).
 *
 * Runs before generic object compression in `compressToolResult` so file
 * content, grep matches, and directory listings render with a 1-line header +
 * real lines instead of `Type: Object(N keys)` with an 80-char slice.
 */

export type ObservationFidelityCause =
  | "bounded-read-passthrough"
  | "envelope-unwrapped"
  | "tier-budget-preserved";

export interface ObservationFidelitySignal {
  readonly cause: ObservationFidelityCause;
  readonly reason: string;
}

export interface StructuredEnvelopeResult {
  readonly content: string;
  readonly stored?: { readonly key: string; readonly value: string };
  readonly continuation?: string;
  readonly fidelity: ObservationFidelitySignal;
}

/** Max line span eligible for bounded `file-read` pass-through. */
export const BOUNDED_READ_MAX_LINES = 250;

/** Max content char count eligible for bounded `file-read` pass-through. */
export const BOUNDED_READ_MAX_CHARS = 16_000;

/** Prior tier char cap (pre-HIL R1) used to detect widened-tier preservation. */
export const LEGACY_OBSERVATION_CAP_CHARS = 1200;

type JsonRecord = Record<string, unknown>;

type PreviewPlainFn = (
  text: string,
  toolName: string,
  key: string,
  previewItems: number,
  maxChars?: number,
) => { readonly content: string; readonly continuation: string };

const FILE_READ_NOTE_KEYS: ReadonlySet<string> = new Set([
  "content",
  "path",
  "note",
  "encoding",
]);

const isRecord = (v: unknown): v is JsonRecord =>
  v !== null && typeof v === "object" && !Array.isArray(v);

interface FileReadRangeEnvelope {
  readonly content: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly continues: boolean;
  readonly nextOffset?: number;
  readonly path?: string;
  readonly note?: string;
}

function asFileReadRange(obj: JsonRecord): FileReadRangeEnvelope | undefined {
  if (
    typeof obj.content !== "string" ||
    typeof obj.startLine !== "number" ||
    typeof obj.endLine !== "number" ||
    typeof obj.totalLines !== "number" ||
    typeof obj.continues !== "boolean"
  ) {
    return undefined;
  }
  return {
    content: obj.content,
    startLine: obj.startLine,
    endLine: obj.endLine,
    totalLines: obj.totalLines,
    continues: obj.continues,
    ...(typeof obj.nextOffset === "number" ? { nextOffset: obj.nextOffset } : {}),
    ...(typeof obj.path === "string" ? { path: obj.path } : {}),
    ...(typeof obj.note === "string" ? { note: obj.note } : {}),
  };
}

interface FileReadNoteEnvelope {
  readonly content: string;
  readonly path: string;
  readonly note?: string;
}

function asFileReadNote(obj: JsonRecord, toolName: string): FileReadNoteEnvelope | undefined {
  if (typeof obj.content !== "string" || typeof obj.path !== "string") return undefined;
  if (typeof obj.note !== "string" && toolName !== "file-read") return undefined;
  for (const k of Object.keys(obj)) {
    if (!FILE_READ_NOTE_KEYS.has(k)) return undefined;
  }
  return {
    content: obj.content,
    path: obj.path,
    ...(typeof obj.note === "string" ? { note: obj.note } : {}),
  };
}

interface GrepMatch {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

interface GrepEnvelope {
  readonly matches: readonly GrepMatch[];
  readonly totalMatches: number;
  readonly filesScanned: number;
  readonly truncated: boolean;
  readonly note?: string;
}

function asGrepEnvelope(obj: JsonRecord): GrepEnvelope | undefined {
  if (
    !Array.isArray(obj.matches) ||
    typeof obj.totalMatches !== "number" ||
    typeof obj.filesScanned !== "number" ||
    typeof obj.truncated !== "boolean"
  ) {
    return undefined;
  }
  const matches: GrepMatch[] = [];
  for (const item of obj.matches) {
    if (
      !isRecord(item) ||
      typeof item.file !== "string" ||
      typeof item.line !== "number" ||
      typeof item.text !== "string"
    ) {
      return undefined;
    }
    matches.push({ file: item.file, line: item.line, text: item.text });
  }
  return {
    matches,
    totalMatches: obj.totalMatches,
    filesScanned: obj.filesScanned,
    truncated: obj.truncated,
    ...(typeof obj.note === "string" ? { note: obj.note } : {}),
  };
}

interface DirEntry {
  readonly name: string;
  readonly type: string;
  readonly bytes?: number;
}

interface ListDirectoryEnvelope {
  readonly root: string;
  readonly path: string;
  readonly entries: readonly DirEntry[];
  readonly note?: string;
  readonly additionalRoots?: readonly { readonly path: string; readonly access: string }[];
}

function asListDirectoryEnvelope(obj: JsonRecord): ListDirectoryEnvelope | undefined {
  if (
    typeof obj.root !== "string" ||
    typeof obj.path !== "string" ||
    !Array.isArray(obj.entries)
  ) {
    return undefined;
  }
  const entries: DirEntry[] = [];
  for (const item of obj.entries) {
    if (typeof item === "string") {
      entries.push({ name: item, type: "entry" });
    } else if (isRecord(item) && typeof item.name === "string" && typeof item.type === "string") {
      entries.push({
        name: item.name,
        type: item.type,
        ...(typeof item.bytes === "number" ? { bytes: item.bytes } : {}),
      });
    } else {
      return undefined;
    }
  }
  const additionalRoots = Array.isArray(obj.additionalRoots)
    ? obj.additionalRoots
        .filter((r): r is { path: string; access: string } =>
          isRecord(r) && typeof r.path === "string" && typeof r.access === "string",
        )
    : undefined;
  return {
    root: obj.root,
    path: obj.path,
    entries,
    ...(typeof obj.note === "string" ? { note: obj.note } : {}),
    ...(additionalRoots && additionalRoots.length > 0 ? { additionalRoots } : {}),
  };
}

function formatDirEntry(entry: DirEntry): string {
  if (entry.type === "dir") return `${entry.name}/`;
  return typeof entry.bytes === "number" ? `${entry.name} (${entry.bytes} B)` : entry.name;
}

function renderWithHeader(
  header: string,
  body: string,
  toolName: string,
  budget: number,
  previewItems: number,
  nextKey: () => string,
  previewPlain: PreviewPlainFn,
  fidelity: ObservationFidelitySignal,
): StructuredEnvelopeResult {
  const full = body.length > 0 ? `${header}\n${body}` : header;
  if (full.length <= budget) {
    return { content: full, fidelity };
  }
  const key = nextKey();
  const room = Math.max(200, budget - header.length - 1);
  const preview = previewPlain(body, toolName, key, previewItems, room);
  return {
    content: `${header}\n${preview.content}`,
    stored: { key, value: body },
    continuation: preview.continuation,
    fidelity,
  };
}

/**
 * Unwrap structured `file-read`, `grep`, and `list-directory` JSON envelopes
 * into a 1-line header plus direct content (or plain-text preview when over
 * budget). Returns `undefined` when `result` is not one of these envelopes.
 */
export function unwrapStructuredEnvelope(
  result: string,
  toolName: string,
  budget: number,
  previewItems: number,
  nextKey: () => string,
  previewPlain: PreviewPlainFn,
): StructuredEnvelopeResult | undefined {
  const trimmed = result.trimStart();
  if (!trimmed.startsWith("{")) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  const fileRange = asFileReadRange(parsed);
  if (fileRange !== undefined) {
    const pathLabel = fileRange.path && fileRange.path.length > 0 ? fileRange.path : toolName;
    const contPart = fileRange.continues
      ? fileRange.nextOffset !== undefined
        ? ` (continues; nextOffset=${fileRange.nextOffset})`
        : " (continues)"
      : "";
    const notePart = fileRange.note ? ` | note: ${fileRange.note}` : "";
    const header =
      `[file-read: ${pathLabel} lines ${fileRange.startLine}-${fileRange.endLine} of ${fileRange.totalLines}${contPart}${notePart}]`;
    const lineSpan = fileRange.endLine >= fileRange.startLine
      ? fileRange.endLine - fileRange.startLine + 1
      : 0;
    if (lineSpan <= BOUNDED_READ_MAX_LINES && fileRange.content.length <= BOUNDED_READ_MAX_CHARS) {
      return {
        content: fileRange.content.length > 0 ? `${header}\n${fileRange.content}` : header,
        fidelity: {
          cause: "bounded-read-passthrough",
          reason: `bounded file-read (${lineSpan} lines, ${fileRange.content.length} chars) passed through intact`,
        },
      };
    }
    return renderWithHeader(
      header,
      fileRange.content,
      toolName,
      budget,
      previewItems,
      nextKey,
      previewPlain,
      {
        cause: "envelope-unwrapped",
        reason: `file-read range envelope unwrapped (${lineSpan} lines, ${fileRange.content.length} chars)`,
      },
    );
  }

  const fileNote = asFileReadNote(parsed, toolName);
  if (fileNote !== undefined) {
    const notePart = fileNote.note ? ` | note: ${fileNote.note}` : "";
    const header = `[file-read: ${fileNote.path}${notePart}]`;
    return renderWithHeader(
      header,
      fileNote.content,
      toolName,
      budget,
      previewItems,
      nextKey,
      previewPlain,
      {
        cause: "envelope-unwrapped",
        reason: `file-read envelope unwrapped (${fileNote.content.length} chars)`,
      },
    );
  }

  const grepEnv = asGrepEnvelope(parsed);
  if (grepEnv !== undefined) {
    const matchWord = grepEnv.totalMatches === 1 ? "match" : "matches";
    const fileWord = grepEnv.filesScanned === 1 ? "file" : "files";
    const truncPart = grepEnv.truncated ? " (truncated)" : "";
    const notePart = grepEnv.note ? ` | note: ${grepEnv.note}` : "";
    const header =
      `[grep: ${grepEnv.totalMatches} ${matchWord} across ${grepEnv.filesScanned} ${fileWord}${truncPart}${notePart}]`;
    const body =
      grepEnv.matches.length === 0
        ? "(no matches)"
        : grepEnv.matches.map((m) => `${m.file}:${m.line}: ${m.text}`).join("\n");
    return renderWithHeader(
      header,
      body,
      toolName,
      budget,
      previewItems,
      nextKey,
      previewPlain,
      {
        cause: "envelope-unwrapped",
        reason: `grep envelope unwrapped (${grepEnv.totalMatches} ${matchWord} across ${grepEnv.filesScanned} ${fileWord})`,
      },
    );
  }

  const listDir = asListDirectoryEnvelope(parsed);
  if (listDir !== undefined) {
    const entryWord = listDir.entries.length === 1 ? "entry" : "entries";
    const extraPart = listDir.additionalRoots
      ? ` | additionalRoots=${listDir.additionalRoots.map((r) => `${r.path}(${r.access})`).join(",")}`
      : "";
    const notePart = listDir.note ? ` | note: ${listDir.note}` : "";
    const label = toolName === "file-read" ? "list-directory" : toolName || "list-directory";
    const header =
      `[${label}: ${listDir.path} (${listDir.entries.length} ${entryWord}; root=${listDir.root})${extraPart}${notePart}]`;
    const body =
      listDir.entries.length === 0
        ? "(empty directory)"
        : listDir.entries.map(formatDirEntry).join("\n");
    return renderWithHeader(
      header,
      body,
      toolName,
      budget,
      previewItems,
      nextKey,
      previewPlain,
      {
        cause: "envelope-unwrapped",
        reason: `list-directory envelope unwrapped (${listDir.entries.length} ${entryWord})`,
      },
    );
  }

  return undefined;
}

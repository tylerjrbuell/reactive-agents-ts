const RECORD_ARRAY_KEYS = ["items", "records", "rows", "data", "entries"] as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isRecordArray = (v: unknown): v is readonly Record<string, unknown>[] =>
  Array.isArray(v) && v.length >= 3 && v.every(isPlainObject);

/**
 * Inspect raw spilled payload text and, when it is a JSON array of >=3 plain
 * objects (or a wrapper object holding one), return a compact 1-line hint
 * naming record count, up to 5 sample keys, and `recall(key, filter, aggregate)`
 * syntax. Pure and never throws.
 */
export function formatJsonDatasetHint(
  rawContent: string | undefined,
  storedKey: string | undefined,
): string | undefined {
  if (!rawContent || !storedKey) return undefined;
  const trimmed = rawContent.trimStart();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }

  let records: readonly Record<string, unknown>[] | undefined;
  if (isRecordArray(parsed)) {
    records = parsed;
  } else if (isPlainObject(parsed)) {
    for (const k of RECORD_ARRAY_KEYS) {
      if (isRecordArray(parsed[k])) {
        records = parsed[k];
        break;
      }
    }
    if (records === undefined) {
      let best: readonly Record<string, unknown>[] | undefined;
      for (const val of Object.values(parsed)) {
        if (isRecordArray(val) && (best === undefined || val.length > best.length)) {
          best = val;
        }
      }
      records = best;
    }
  }
  if (records === undefined) return undefined;

  const sampleKeys = Object.keys(records[0] ?? {}).slice(0, 5);
  const keysPart = sampleKeys.length > 0 ? `; keys: ${sampleKeys.join(", ")}` : "";
  return `JSON dataset (${records.length} records${keysPart}). Filter/aggregate: recall({"key": "${storedKey}", "filter": "field=value", "aggregate": "sum:field"}).`;
}

/**
 * Format the model-facing footer appended to a compressed tool-result preview.
 * When `allItemsShown` is true, emits only a neutral spill-path note (no coercive
 * truncation/recall bait). Otherwise surfaces the spilled file path, warns against
 * guessing omitted values, and advertises `recall(key, query)` when exposed.
 */
export function formatCompressedPreviewFooter(args: {
  readonly storedKey: string;
  readonly continuation: string;
  readonly recallExposed: boolean;
  readonly spilledPath?: string;
  readonly rawContent?: string;
  readonly allItemsShown?: boolean;
}): string {
  const { storedKey, continuation, recallExposed, spilledPath, rawContent, allItemsShown } = args;
  if (allItemsShown === true) {
    return spilledPath !== undefined ? `\n[Full raw output saved to ${spilledPath}.]` : "";
  }
  const queryHint = `recall({"key": "${storedKey}", "query": "<term>"})`;
  const filePart = spilledPath !== undefined ? ` Spilled file: ${spilledPath}.` : "";
  const inspectPart = recallExposed
    ? ` Search with ${queryHint} or read the rest with ${continuation}${spilledPath !== undefined ? ` (or read ${spilledPath})` : ""}.`
    : spilledPath !== undefined
      ? ` Read the full output from ${spilledPath}.`
      : "";
  const jsonHint = recallExposed ? formatJsonDatasetHint(rawContent, storedKey) : undefined;
  const jsonSuffix = jsonHint !== undefined ? `\n${jsonHint}` : "";
  return `\n[TRUNCATED PREVIEW — do NOT guess missing values; full output stored under key "${storedKey}" (full result stored as "${storedKey}").${filePart}${inspectPart}]${jsonSuffix}`;
}

const COMPLETE_PREVIEW_RE = /✓ Preview is complete|All \d+ items:/i;

/**
 * Clean up compressed tool output for native function-calling messages and
 * append the single canonical continuation/anti-fabrication footer when cut.
 */
export function formatNativeCompressedPreview(args: {
  readonly toolName: string;
  readonly content: string;
  readonly continuation?: string;
  readonly storedKey?: string;
  readonly recallExposed: boolean;
  readonly spilledPath?: string;
  readonly rawContent?: string;
}): string {
  const { toolName, continuation, storedKey, recallExposed, spilledPath, rawContent } = args;
  const allItemsShown = continuation === undefined || COMPLETE_PREVIEW_RE.test(args.content);
  const previewLabel = allItemsShown ? "complete preview" : "compressed preview";
  let content = args.content
    .replace(/^\[STORED: [^\]]+\]\n?/m, `[${toolName} result — ${previewLabel}]\n`)
    .replace(/\s*—\s*only call recall if extra raw fields are needed/gi, "")
    .replace(/— use recall\((?:\{"key"\s*:\s*)?"[^"]+"[^\n]*/g, "")
    .replace(/— call recall[^\n]*/g, "")
    .replace(/— full text is stored[^\n]*/g, "")
    .replace(/— full data is stored[^\n]*/g, "")
    .replace(/— full object is stored[^\n]*/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!allItemsShown) {
    content = content.replace(/✓ Preview (?:covers|includes|is complete)[^\n]*/g, "").trim();
  }
  if (allItemsShown) {
    if (spilledPath !== undefined) content += `\n[Full raw output saved to ${spilledPath}.]`;
  } else if (continuation !== undefined && storedKey !== undefined) {
    content += formatCompressedPreviewFooter({ storedKey, continuation, recallExposed, spilledPath, rawContent });
  }
  return content;
}

/**
 * Format the model-facing footer appended to a compressed tool-result preview.
 * Surfaces the spilled file path (when written to disk), forbids guessing or
 * fabricating unseen values, and advertises `recall(key, query)` before chunked reads.
 */
export function formatCompressedPreviewFooter(args: {
  readonly storedKey: string;
  readonly continuation: string;
  readonly recallExposed: boolean;
  readonly spilledPath?: string;
}): string {
  const { storedKey, continuation, recallExposed, spilledPath } = args;
  const queryHint = `recall({"key": "${storedKey}", "query": "<term>"})`;
  const filePart = spilledPath !== undefined ? ` Spilled file: ${spilledPath}.` : "";
  const inspectPart = recallExposed
    ? ` Search with ${queryHint} or read the rest with ${continuation}${spilledPath !== undefined ? ` (or read ${spilledPath})` : ""}.`
    : spilledPath !== undefined
      ? ` Read the full output from ${spilledPath}.`
      : "";
  return `\n[preview only; full result stored as "${storedKey}".${filePart} Do NOT guess or fabricate values outside the visible preview.${inspectPart}]`;
}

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
}): string {
  const { toolName, continuation, storedKey, recallExposed, spilledPath } = args;
  const previewLabel = continuation === undefined ? "complete preview" : "compressed preview";
  let content = args.content
    .replace(/^\[STORED: [^\]]+\]\n?/m, `[${toolName} result — ${previewLabel}]\n`)
    .replace(/— use recall\((?:\{"key"\s*:\s*)?"[^"]+"[^\n]*/g, "")
    .replace(/— call recall[^\n]*/g, "")
    .replace(/— full text is stored[^\n]*/g, "")
    .replace(/— full data is stored[^\n]*/g, "")
    .replace(/— full object is stored[^\n]*/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (continuation !== undefined) {
    content = content.replace(/✓ Preview (?:covers|includes|is complete)[^\n]*/g, "").trim();
  }
  if (continuation !== undefined && storedKey !== undefined) {
    content += formatCompressedPreviewFooter({ storedKey, continuation, recallExposed, spilledPath });
  }
  return content;
}

/**
 * Think phase — the tool index text.
 *
 * One line per tool the schema allocator presents as `index`
 * (tool-schema-allocator.ts): name and a one-line purpose, so the model knows
 * a permitted tool exists without paying for its schema. A call by name
 * resolves (the resolver heals against `universe`), and from the next turn the
 * tool is pinned with its full schema. Tools with a schema on the wire never
 * get a line: the schema is the disclosure (the 2026-08-19 double-payment
 * fix). Re-exported from `think.ts` so existing import paths still resolve.
 */

import { compactToolDescription, type ToolSchema } from "../attend/tool-formatting.js";
import { isHarnessTool } from "./wire-parameter-schema.js";

/** Chars of a listed tool's one-line description. */
const INDEX_LINE_CHARS = 120;

/** One index line: the tool's name and the first sentence of its description, bounded. */
function indexLine(ts: ToolSchema): string {
  const first = compactToolDescription(ts, "summary").split(/(?<=[.!?])\s/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  const line = first.length > INDEX_LINE_CHARS ? `${first.slice(0, INDEX_LINE_CHARS)}…` : first;
  return `- ${ts.name}: ${line}`;
}

/**
 * The index text for `listed` (the allocation's `index` tools, in order).
 * Harness tools are never listed: a hidden one is hidden by its own offer rule
 * (`recall` before anything is stored). `maxEntries`
 * (`toolIndexMaxEntries`) caps the lines; the overflow is reported as a count,
 * and points at `discover-tools` only when that tool is registered
 * (`discoveryOffered`). Empty when nothing is listed.
 */
export function buildToolIndexText(
  listed: readonly ToolSchema[],
  maxEntries?: number,
  discoveryOffered = false,
): string {
  const lines = listed.filter((ts) => !isHarnessTool(ts));
  const capped = maxEntries && maxEntries > 0 && lines.length > maxEntries ? lines.slice(0, maxEntries) : lines;
  const overflow = lines.length - capped.length;
  const parts: string[] = [];
  if (capped.length > 0) {
    parts.push(
      `More tools you may use (call one by name; its full schema is sent once used):\n` +
        capped.map(indexLine).join("\n"),
    );
  }
  if (overflow > 0) {
    parts.push(
      discoveryOffered
        ? `${overflow} additional tool(s) exist beyond what's shown above — call discover-tools with a query to search them.`
        : `${overflow} additional tool(s) exist beyond what's shown above.`,
    );
  }
  return parts.join("\n");
}

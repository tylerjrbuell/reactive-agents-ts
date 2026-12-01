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

import type { ToolSchema } from "../attend/tool-formatting.js";
import { indexPurpose, isHarnessTool } from "./wire-parameter-schema.js";

/** One index line: the tool's name and its one-line purpose (the same text a native-FC stub carries). */
function indexLine(ts: ToolSchema): string {
  return `- ${ts.name}: ${indexPurpose(ts)}`;
}

/**
 * The index tools that ship as callable wire stubs on native FC (harness tools
 * never; `maxEntries` caps them like the index text). Empty when the driver is
 * not native FC: the index text lists them instead.
 */
export function indexStubTools(listed: readonly ToolSchema[], nativeFC: boolean, maxEntries?: number): readonly ToolSchema[] {
  if (!nativeFC) return [];
  const lines = listed.filter((ts) => !isHarnessTool(ts));
  return maxEntries && maxEntries > 0 && lines.length > maxEntries ? lines.slice(0, maxEntries) : lines;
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

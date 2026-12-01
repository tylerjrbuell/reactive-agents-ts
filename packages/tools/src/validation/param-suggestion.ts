import type { ToolParameter } from "../types.js";
import { editDistance } from "../healing/edit-distance.js";

/** Lowercase, separators dropped: `page_id`, `pageId` and `page-id` compare equal. */
const normalize = (name: string): string => name.toLowerCase().replace(/[-_\s]/g, "");

/** Largest edit distance still read as a typo of a parameter name. */
const MAX_TYPO_DISTANCE = 2;

/**
 * How close `unknownKey` is to `param` (lower is closer), or undefined when it
 * is not a near miss. 0: equal once case and separators are dropped. 1: one
 * name contains the other (`id` in `page_id`). 2 + d: edit distance d ≤ 2.
 */
function nearMissRank(unknownKey: string, param: string): number | undefined {
  const a = normalize(unknownKey);
  const b = normalize(param);
  if (a.length === 0 || b.length === 0) return undefined;
  if (a === b) return 0;
  if (Math.min(a.length, b.length) >= 2 && (b.includes(a) || a.includes(b))) return 1;
  const d = editDistance(a, b);
  return d <= MAX_TYPO_DISTANCE ? 2 + d : undefined;
}

/**
 * The parameter an unknown argument name most likely meant, or undefined.
 * Deterministic: only parameters the call did not already fill are candidates;
 * closest rank wins, then a required parameter, then declaration order.
 */
export function suggestParameter(
  unknownKey: string,
  parameters: readonly ToolParameter[],
  args: Readonly<Record<string, unknown>>,
): string | undefined {
  let best: { readonly name: string; readonly rank: number; readonly required: boolean } | undefined;
  for (const p of parameters) {
    if (args[p.name] !== undefined && args[p.name] !== null) continue;
    const rank = nearMissRank(unknownKey, p.name);
    if (rank === undefined) continue;
    const required = p.required === true;
    if (best === undefined || rank < best.rank || (rank === best.rank && required && !best.required)) {
      best = { name: p.name, rank, required };
    }
  }
  return best?.name;
}

/**
 * ` Did you mean "page_id" instead of "id"?` for each unknown argument with a
 * near-miss parameter (one suggestion per parameter), else the empty string.
 * Appended to the validator's "Valid call" hint.
 */
export function didYouMeanHint(
  unknownKeys: readonly string[],
  parameters: readonly ToolParameter[],
  args: Readonly<Record<string, unknown>>,
): string {
  const used = new Set<string>();
  const pairs: string[] = [];
  for (const key of unknownKeys) {
    const remaining = parameters.filter((p) => !used.has(p.name));
    const match = suggestParameter(key, remaining, args);
    if (match === undefined) continue;
    used.add(match);
    pairs.push(`"${match}" instead of "${key}"`);
  }
  return pairs.length > 0 ? ` Did you mean ${pairs.join(", ")}?` : "";
}

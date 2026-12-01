/**
 * Usage ranking of saved prompts: the one comparator the picker (`prompt-picker.ts`) and the
 * Prompts library sort share, plus the library's "used N times" hint. Pure. The counters come
 * from the server (`use_count`, `last_used_at`); a prompt without them reads as never used.
 */
import { formatRelativeTime } from "@reactive-agents/ui-core";
import type { StoredPrompt } from "./stores/prompt-store.js";

/** The library's sort choices. */
export type PromptSort = "recent" | "most-used" | "newest";

/** Sort choices with their labels, in display order. */
export const PROMPT_SORTS: ReadonlyArray<{ readonly value: PromptSort; readonly label: string }> = [
  { value: "recent", label: "Recent" },
  { value: "most-used", label: "Most used" },
  { value: "newest", label: "Newest" },
];

const lastUsed = (p: StoredPrompt): number => p.lastUsedAt ?? 0;
const count = (p: StoredPrompt): number => p.useCount ?? 0;

/**
 * Recent use first (latest `lastUsedAt`), then more used; 0 on a tie, so a stable sort keeps store
 * order and a prompt never used stays after every used one in store order.
 */
export function compareByRecentUse(a: StoredPrompt, b: StoredPrompt): number {
  return lastUsed(b) - lastUsed(a) || count(b) - count(a);
}

/** `prompts` ordered by `mode`; never mutates its input, ties keep store order. */
export function sortPrompts(prompts: readonly StoredPrompt[], mode: PromptSort): StoredPrompt[] {
  const compare =
    mode === "recent"
      ? compareByRecentUse
      : mode === "most-used"
        ? (a: StoredPrompt, b: StoredPrompt) => count(b) - count(a) || lastUsed(b) - lastUsed(a)
        : (a: StoredPrompt, b: StoredPrompt) => b.createdAt - a.createdAt;
  return prompts
    .map((p, at) => ({ p, at }))
    .sort((a, b) => compare(a.p, b.p) || a.at - b.at)
    .map(({ p }) => p);
}

/** The library's small hint: "Used 3 times, last used 2 hours ago", or "Not used yet". */
export function usageHint(p: StoredPrompt, now: number): string {
  const n = count(p);
  if (n === 0 || p.lastUsedAt == null) return "Not used yet";
  return `Used ${n} ${n === 1 ? "time" : "times"}, last used ${formatRelativeTime(p.lastUsedAt, now)}`;
}

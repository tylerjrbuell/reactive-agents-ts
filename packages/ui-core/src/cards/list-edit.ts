/**
 * Headless rules of a list editor: a field that holds a list the person adds to and removes
 * from (blocked phrases, allowed folders, tool names). Add trims and ignores a repeat; remove
 * and replace work by index; a problem with one entry is a {@link ListIssue}. Everything is pure
 * and returns a new array, so any framework's state can hold the result.
 */

/** A problem with one entry, in words a person can act on. */
export interface ListIssue {
  readonly index: number;
  readonly message: string;
}

/** The entries in typed text: split on commas and new lines, trimmed, blanks dropped. */
export const splitEntries = (text: string): string[] =>
  text
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter((s) => s !== "");

/** The list with each new entry appended unless its key is already there (first wins). */
export function addUnique<T>(list: readonly T[], entries: readonly T[], keyOf: (item: T) => string = String): T[] {
  const seen = new Set(list.map(keyOf));
  const out = [...list];
  for (const entry of entries) {
    const key = keyOf(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/** True when an entry with this key is already in the list. */
export const isListed = <T>(list: readonly T[], key: string, keyOf: (item: T) => string = String): boolean => list.some((item) => keyOf(item) === key);

/** The list without entry `index`. */
export const removeAt = <T>(list: readonly T[], index: number): T[] => list.filter((_, i) => i !== index);

/** The list with entry `index` replaced. */
export const replaceAt = <T>(list: readonly T[], index: number, item: T): T[] => list.map((x, i) => (i === index ? item : x));

/** One issue per entry whose key already appeared earlier in the list (`message(key)` words it). */
export function duplicateIssues<T>(list: readonly T[], message: (key: string) => string, keyOf: (item: T) => string = String): ListIssue[] {
  const seen = new Set<string>();
  const issues: ListIssue[] = [];
  list.forEach((item, index) => {
    const key = keyOf(item);
    if (seen.has(key)) issues.push({ index, message: message(key) });
    seen.add(key);
  });
  return issues;
}

/** The issues that belong to entry `index`. */
export const issuesAt = (issues: readonly ListIssue[], index: number): ListIssue[] => issues.filter((i) => i.index === index);

/** `undefined` for an empty list: a config key drops out instead of holding `[]`. */
export const listOrUndefined = <T>(list: readonly T[]): T[] | undefined => (list.length > 0 ? [...list] : undefined);

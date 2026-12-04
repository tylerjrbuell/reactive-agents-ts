/** Repeated calls of one tool collapse to a single chip (`name ×n`), keeping first-seen order and a unique key. */
export function groupToolNames(names: readonly string[]): { name: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count }));
}

/** "Used: todo ×2, docs/get_doc ×5": the tools an iteration called, grouped like the row's chips, first-seen order. Empty input gives "". */
export function usedSummary(names: readonly string[]): string {
  if (names.length === 0) return "";
  return `Used: ${groupToolNames(names).map((g) => (g.count > 1 ? `${g.name} ×${g.count}` : g.name)).join(", ")}`;
}

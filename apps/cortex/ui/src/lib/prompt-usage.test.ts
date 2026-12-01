import { describe, expect, test } from "bun:test";
import { sortPrompts, usageHint, PROMPT_SORTS } from "./prompt-usage.js";
import type { StoredPrompt } from "./stores/prompt-store.js";

const p = (id: number, use?: { n: number; at: number | null }, createdAt = id): StoredPrompt => ({
  id,
  name: `p${id}`,
  body: `b${id}`,
  type: "task",
  tags: "",
  attachments: { tools: [], mcpServerIds: [] },
  ...(use ? { useCount: use.n, lastUsedAt: use.at } : {}),
  createdAt,
  updatedAt: createdAt,
});
const ids = (l: readonly StoredPrompt[]) => l.map((x) => x.id);

describe("sortPrompts", () => {
  // Store order is created-desc, as the server lists it.
  const store = [p(4), p(3, { n: 1, at: 500 }), p(2, { n: 9, at: 100 }), p(1, { n: 2, at: 900 })];

  test("recent: latest use first, never-used keep store order at the end", () => {
    expect(ids(sortPrompts(store, "recent"))).toEqual([1, 3, 2, 4]);
  });

  test("most-used: highest count first, ties by recency, never-used last in store order", () => {
    expect(ids(sortPrompts(store, "most-used"))).toEqual([2, 1, 3, 4]);
    expect(ids(sortPrompts([p(5, { n: 2, at: 10 }), p(6, { n: 2, at: 20 })], "most-used"))).toEqual([6, 5]);
  });

  test("newest: by creation time, stable on ties", () => {
    expect(ids(sortPrompts([p(1, undefined, 5), p(2, undefined, 9), p(3, undefined, 9)], "newest"))).toEqual([2, 3, 1]);
  });

  test("does not mutate its input and treats a missing usage as never used", () => {
    const input = [p(1), p(2, { n: 1, at: 5 })];
    expect(ids(sortPrompts(input, "recent"))).toEqual([2, 1]);
    expect(ids(input)).toEqual([1, 2]);
  });

  test("offers exactly Recent, Most used, Newest", () => {
    expect(PROMPT_SORTS.map((s) => s.label)).toEqual(["Recent", "Most used", "Newest"]);
  });
});

describe("usageHint", () => {
  const now = 1_000_000_000;
  test("a never-used prompt says so", () => {
    expect(usageHint(p(1), now)).toBe("Not used yet");
    expect(usageHint(p(1, { n: 0, at: null }), now)).toBe("Not used yet");
  });
  test("counts, singular and plural, with a last-used time", () => {
    expect(usageHint(p(1, { n: 1, at: now - 60_000 }), now)).toMatch(/^Used 1 time, last used /);
    expect(usageHint(p(1, { n: 3, at: now - 60_000 }), now)).toMatch(/^Used 3 times, last used /);
  });
});

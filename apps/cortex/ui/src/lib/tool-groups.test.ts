import { expect, test } from "bun:test";
import { groupToolNames, usedSummary } from "./tool-groups.js";

test("usedSummary groups repeats with counts, keeps first-seen order, and is empty without tools", () => {
  expect(usedSummary(["todo", "todo", "docs/version", "docs/get_doc", "docs/get_doc"])).toBe("Used: todo ×2, docs/version, docs/get_doc ×2");
  expect(usedSummary(["b", "a"])).toBe("Used: b, a");
  expect(usedSummary([])).toBe("");
});

test("repeated tools collapse to one keyed entry with a count, in first-seen order", () => {
  expect(groupToolNames(["a/get", "b/run", "a/get"])).toEqual([
    { name: "a/get", count: 2 },
    { name: "b/run", count: 1 },
  ]);
  expect(groupToolNames([])).toEqual([]);
});

import { describe, expect, it } from "bun:test";
import { addUnique, duplicateIssues, isListed, issuesAt, listOrUndefined, removeAt, replaceAt, splitEntries } from "../src/cards/list-edit.js";

describe("list editing", () => {
  it("splits typed text on commas and new lines, trimmed, blanks dropped", () => {
    expect(splitEntries(" a, b\nc ,, \n")).toEqual(["a", "b", "c"]);
    expect(splitEntries("   ")).toEqual([]);
  });

  it("add appends new entries and ignores a repeat (first wins), without touching the input", () => {
    const list = ["a", "b"];
    expect(addUnique(list, ["b", "c", "c", "d"])).toEqual(["a", "b", "c", "d"]);
    expect(list).toEqual(["a", "b"]);
  });

  it("add and listed-check work on objects by key", () => {
    const roots = [{ path: "/a" }];
    const key = (r: { path: string }) => r.path;
    expect(addUnique(roots, [{ path: "/a" }, { path: "/b" }], key)).toEqual([{ path: "/a" }, { path: "/b" }]);
    expect(isListed(roots, "/a", key)).toBe(true);
    expect(isListed(roots, "/z", key)).toBe(false);
  });

  it("remove and replace work by index and leave the input alone", () => {
    const list = ["a", "b", "c"];
    expect(removeAt(list, 1)).toEqual(["a", "c"]);
    expect(replaceAt(list, 1, "x")).toEqual(["a", "x", "c"]);
    expect(removeAt(list, 9)).toEqual(list);
    expect(list).toEqual(["a", "b", "c"]);
  });

  it("flags each repeat at its own index with the host's wording; issuesAt picks one entry's", () => {
    const issues = duplicateIssues(["a", "b", "a", "a"], (k) => `${k} is listed twice`);
    expect(issues).toEqual([
      { index: 2, message: "a is listed twice" },
      { index: 3, message: "a is listed twice" },
    ]);
    expect(issuesAt(issues, 3)).toEqual([{ index: 3, message: "a is listed twice" }]);
    expect(issuesAt(issues, 0)).toEqual([]);
  });

  it("an empty list becomes undefined so the key drops out of a config", () => {
    expect(listOrUndefined([])).toBeUndefined();
    expect(listOrUndefined(["a"])).toEqual(["a"]);
  });
});

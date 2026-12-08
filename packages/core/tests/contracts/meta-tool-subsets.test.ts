// Run: bun run repo test packages/core/tests/contracts/meta-tool-subsets.test.ts
//
// Drift pins: every named meta-tool subset is a subset of META_TOOLS, so a
// rename or removal in META_TOOLS fails here instead of silently desyncing a
// consumer. Exact membership is pinned too: owners swap their local copies for
// these sets and must keep today's behavior.
import { describe, it, expect } from "bun:test";
import {
  EXTRACTION_SKIP_META_TOOLS,
  HARNESS_PSEUDO_TOOLS,
  INTROSPECTION_META_TOOLS,
  META_TOOLS,
  TERMINAL_META_TOOLS,
} from "../../src/index.js";

const SUBSETS: ReadonlyArray<readonly [string, ReadonlySet<string>, ReadonlyArray<string>]> = [
  ["TERMINAL_META_TOOLS", TERMINAL_META_TOOLS, ["final-answer", "task-complete"]],
  ["INTROSPECTION_META_TOOLS", INTROSPECTION_META_TOOLS, ["brief", "pulse", "todo", "find", "recall", "checkpoint"]],
  ["EXTRACTION_SKIP_META_TOOLS", EXTRACTION_SKIP_META_TOOLS, ["brief", "pulse", "todo", "recall", "find", "final-answer"]],
];

describe("meta-tool subsets", () => {
  for (const [name, set, members] of SUBSETS) {
    it(`${name} is a subset of META_TOOLS`, () => {
      for (const t of set) expect(META_TOOLS.has(t)).toBe(true);
    });
    it(`${name} membership is pinned`, () => {
      expect([...set].sort()).toEqual([...members].sort());
    });
  }

  it("introspection and terminal sets are disjoint", () => {
    for (const t of INTROSPECTION_META_TOOLS) expect(TERMINAL_META_TOOLS.has(t)).toBe(false);
  });

  it("no subset overlaps the harness pseudo tools", () => {
    for (const [, set] of SUBSETS) for (const t of set) expect(HARNESS_PSEUDO_TOOLS.has(t)).toBe(false);
  });
});

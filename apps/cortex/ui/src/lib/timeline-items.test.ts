import { describe, expect, test } from "bun:test";
import { flattenTimeline } from "./timeline-items.js";
import type { TimelineGroup } from "./stores/timeline-store.js";
import type { TimelineRow } from "./stores/timeline-filter.js";

const row = (seq: number, iteration: number): TimelineRow => ({ id: `${seq}-x`, seq, ts: seq, iteration, category: "tool", kind: "tool-call-start", title: `t${seq}` });
const groups: TimelineGroup[] = [
  { iteration: 1, rows: [row(1, 1), row(2, 1)] },
  { iteration: 2, rows: [row(3, 2)] },
];

describe("flattenTimeline", () => {
  test("one header per loop, then its rows, in order, with unique stable keys", () => {
    const items = flattenTimeline(groups);
    expect(items.map((i) => i.key)).toEqual(["loop-1", "1-x", "2-x", "loop-2", "3-x"]);
    expect(new Set(items.map((i) => i.key)).size).toBe(items.length);
    expect(items[0]).toMatchObject({ kind: "head", iteration: 1 });
    expect(items[1]).toMatchObject({ kind: "row", row: groups[0]!.rows[0] });
  });
  test("empty groups give no items", () => {
    expect(flattenTimeline([])).toEqual([]);
  });
});

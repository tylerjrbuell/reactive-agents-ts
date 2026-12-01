import { describe, expect, test } from "bun:test";
import { get, writable } from "svelte/store";
import { inspectionsOf } from "./call-inspections-memo.js";
import { createTimelineStore, type TimelineGroup } from "./stores/timeline-store.js";
import type { TimelineRow } from "./stores/timeline-filter.js";
import { largeRun, runStateOf } from "./large-run-fixture.js";

const timelineOf = (loops: number): TimelineGroup[] => get(createTimelineStore(writable(runStateOf(largeRun({ loops, toolsPerLoop: 1 })))));

describe("inspectionsOf", () => {
  test("the same timeline is built once and shared (drawer and context panel)", () => {
    const tl = timelineOf(2);
    const a = inspectionsOf(tl);
    expect(a.calls).toHaveLength(2);
    expect(inspectionsOf(tl)).toBe(a);
  });
  test("a new timeline (an appended event) recomputes once", () => {
    const a = inspectionsOf(timelineOf(2));
    const next = timelineOf(3);
    const b = inspectionsOf(next);
    expect(b).not.toBe(a);
    expect(b.calls).toHaveLength(3);
    expect(inspectionsOf(next)).toBe(b);
  });
  test("a throwing build is reported as an error, not thrown", () => {
    const bad: TimelineGroup[] = [{ iteration: 1, get rows(): TimelineRow[] { throw new Error("boom"); } }];
    const r = inspectionsOf(bad);
    expect(r.calls).toEqual([]);
    expect(r.error).toBe("boom");
  });
});

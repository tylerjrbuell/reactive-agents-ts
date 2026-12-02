import { describe, expect, test } from "bun:test";
import { buildOffsets, computeWindow, scrollDeltaForIndex, shouldWindow } from "../src/state/virtual-window.js";

const fixed = (n: number, h: number) => buildOffsets(n, () => h);

describe("buildOffsets", () => {
  test("prefix sums with a trailing total", () => {
    const o = buildOffsets(3, (i) => [10, 20, 30][i] ?? 0);
    expect(Array.from(o)).toEqual([0, 10, 30, 60]);
  });
  test("empty list is just a zero total", () => {
    expect(Array.from(buildOffsets(0, () => 10))).toEqual([0]);
  });
});

describe("computeWindow", () => {
  test("empty list: empty range, no padding", () => {
    expect(computeWindow(fixed(0, 30), 0, 600, 3)).toEqual({ start: 0, end: 0, padTop: 0, padBottom: 0, total: 0 });
  });
  test("top: starts at 0 and covers the viewport plus overscan", () => {
    const w = computeWindow(fixed(1000, 30), 0, 600, 5);
    expect(w.start).toBe(0);
    expect(w.end).toBe(25); // 20 visible + 5 overscan
    expect(w.padTop).toBe(0);
    expect(w.padBottom).toBe((1000 - 25) * 30);
    expect(w.total).toBe(30000);
  });
  test("middle: padding plus rendered rows always add up to the total", () => {
    const w = computeWindow(fixed(1000, 30), 15000, 600, 5);
    expect(w.start).toBe(495);
    expect(w.end).toBe(525);
    expect(w.padTop + (w.end - w.start) * 30 + w.padBottom).toBe(30000);
  });
  test("end: clamps to the last row", () => {
    const w = computeWindow(fixed(1000, 30), 99999, 600, 5);
    expect(w.end).toBe(1000);
    expect(w.padBottom).toBe(0);
    expect(w.start).toBeLessThan(1000);
  });
  test("variable heights are respected", () => {
    const o = buildOffsets(100, (i) => (i % 2 === 0 ? 20 : 80)); // 100 per pair
    const w = computeWindow(o, 1000, 200, 0);
    expect(w.start).toBe(20); // offset 1000 is the start of row 20
    expect(o[w.start]).toBe(w.padTop);
    expect(o[w.end]!).toBeGreaterThanOrEqual(1200);
  });
  test("resize: a taller viewport renders more rows", () => {
    const small = computeWindow(fixed(1000, 30), 3000, 300, 2);
    const big = computeWindow(fixed(1000, 30), 3000, 900, 2);
    expect(big.end - big.start).toBeGreaterThan(small.end - small.start);
  });
  test("count shrinks while scrolled past the end: still a valid, non-empty tail", () => {
    const w = computeWindow(fixed(10, 30), 50000, 600, 3);
    expect(w.end).toBe(10);
    expect(w.start).toBeLessThanOrEqual(9);
    expect(w.padBottom).toBe(0);
  });
  test("negative scrollTop (list below the fold) behaves as 0", () => {
    expect(computeWindow(fixed(100, 30), -400, 600, 2).start).toBe(0);
  });
});

describe("shouldWindow", () => {
  test("small lists render whole", () => {
    expect(shouldWindow(50)).toBe(false);
    expect(shouldWindow(5000)).toBe(true);
  });
  test("a custom threshold moves the line", () => {
    expect(shouldWindow(50, 20)).toBe(true);
    expect(shouldWindow(50, 51)).toBe(false);
  });
});

describe("scrollDeltaForIndex", () => {
  const o = fixed(100, 30); // item i spans [30i, 30i+30)
  test("start: item top meets the viewport top", () => {
    expect(scrollDeltaForIndex(o, 10, 0, 300, "start")).toBe(300);
    expect(scrollDeltaForIndex(o, 10, 450, 300, "start")).toBe(-150);
  });
  test("end: item bottom meets the viewport bottom", () => {
    expect(scrollDeltaForIndex(o, 20, 0, 300, "end")).toBe(330);
  });
  test("center: item middle meets the viewport middle", () => {
    expect(scrollDeltaForIndex(o, 20, 0, 300, "center")).toBe(465);
  });
  test("nearest: no move when visible, minimal move otherwise", () => {
    expect(scrollDeltaForIndex(o, 3, 0, 300, "nearest")).toBe(0);
    expect(scrollDeltaForIndex(o, 20, 0, 300, "nearest")).toBe(330);
    expect(scrollDeltaForIndex(o, 2, 200, 300, "nearest")).toBe(-140);
  });
  test("an index outside the list does nothing", () => {
    expect(scrollDeltaForIndex(o, -1, 0, 300)).toBe(0);
    expect(scrollDeltaForIndex(o, 100, 0, 300)).toBe(0);
    expect(scrollDeltaForIndex(o, 1.5, 0, 300)).toBe(0);
  });
});

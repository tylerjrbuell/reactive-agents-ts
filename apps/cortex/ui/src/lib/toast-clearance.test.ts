import { describe, expect, test } from "bun:test";
import { get } from "svelte/store";
import {
  TOAST_BAR_GAP_PX,
  TOAST_EDGE_PX,
  setToastClearance,
  setToastViewport,
  toastBottom,
  toastBottomPx,
  toastColumn,
} from "./toast-clearance.js";

const VP = { width: 1400, height: 900 };

describe("toast clearance", () => {
  test("toast column is the right 360px, narrower on small screens (min 280)", () => {
    expect(toastColumn(1400)).toEqual({ left: 1400 - 24 - 360, right: 1376 });
    expect(toastColumn(390)).toEqual({ left: 24, right: 366 });
    expect(toastColumn(300)).toEqual({ left: 300 - 24 - 280, right: 276 });
  });

  test("no element: the stack keeps the corner", () => {
    expect(toastBottomPx([], VP)).toBe(TOAST_EDGE_PX);
  });

  test("an element that does not reach the toast column is ignored (wide screen composer)", () => {
    expect(toastBottomPx([{ left: 300, right: 900, top: 800 }], VP)).toBe(TOAST_EDGE_PX);
    // touches the column by 8px or less: still ignored
    expect(toastBottomPx([{ left: 300, right: 1016 + 8, top: 800 }], VP)).toBe(TOAST_EDGE_PX);
  });

  test("an overlapping composer lifts the stack just above its top", () => {
    expect(toastBottomPx([{ left: 300, right: 1200, top: 800 }], VP)).toBe(100 + TOAST_BAR_GAP_PX);
  });

  test("dock above composer: the stack clears the topmost overlapping element", () => {
    const composer = { left: 300, right: 1200, top: 820 };
    const dock = { left: 300, right: 1200, top: 760 };
    expect(toastBottomPx([composer, dock], VP)).toBe(140 + TOAST_BAR_GAP_PX);
  });

  test("a tall element that misses the column does not count even when taller than an overlapping one", () => {
    const tallLeft = { left: 0, right: 500, top: 300 };
    const composer = { left: 300, right: 1200, top: 820 };
    expect(toastBottomPx([tallLeft, composer], VP)).toBe(80 + TOAST_BAR_GAP_PX);
  });

  test("mobile: a full-width bar overlaps the column", () => {
    expect(toastBottomPx([{ left: 0, right: 390, top: 700 }], { width: 390, height: 800 })).toBe(100 + TOAST_BAR_GAP_PX);
  });

  test("an element below the viewport bottom never pushes the stack below the corner", () => {
    expect(toastBottomPx([{ left: 0, right: 1400, top: 950 }], VP)).toBe(TOAST_EDGE_PX);
  });

  test("registered elements and viewport move the shared stack; clearing restores it", () => {
    const a = Symbol("a");
    setToastViewport({ width: 1100, height: 800 });
    setToastClearance(a, { left: 100, right: 1000, top: 700 });
    expect(get(toastBottom)).toBe(100 + TOAST_BAR_GAP_PX);
    setToastViewport({ width: 1400, height: 800 }); // column moves right of the element
    expect(get(toastBottom)).toBe(TOAST_EDGE_PX);
    setToastClearance(a, null);
    expect(get(toastBottom)).toBe(TOAST_EDGE_PX);
  });
});

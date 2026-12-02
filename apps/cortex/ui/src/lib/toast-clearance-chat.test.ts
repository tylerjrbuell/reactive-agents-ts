import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { get } from "svelte/store";
import { TOAST_BAR_GAP_PX, TOAST_EDGE_PX, toastBottom, toastKeepClear } from "./toast-clearance.js";

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("toast clearance: chat composer and to-do dock", () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { window: g.window, RO: g.ResizeObserver };
  afterEach(() => {
    g.window = saved.window;
    g.ResizeObserver = saved.RO;
  });

  test("the action tracks a growing bar and releases on destroy", () => {
    let top = 700;
    let fire: () => void = () => {};
    g.window = { innerWidth: 1000, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {} };
    g.ResizeObserver = class {
      constructor(cb: () => void) { fire = cb; }
      observe() {}
      disconnect() {}
    };
    const node = { getBoundingClientRect: () => ({ top, left: 200, right: 900 }) } as unknown as HTMLElement;
    const a = toastKeepClear(node);
    expect(get(toastBottom)).toBe(100 + TOAST_BAR_GAP_PX);
    top = 600; // multi-line input or open To-do grows the bar
    fire();
    expect(get(toastBottom)).toBe(200 + TOAST_BAR_GAP_PX);
    a.destroy();
    expect(get(toastBottom)).toBe(TOAST_EDGE_PX);
  });

  test("the composer and the to-do dock (above it) both register, so the stack clears the dock's Add button", () => {
    expect(read("./components/chat/ChatComposer.svelte")).toContain("use:toastKeepClear");
    const dock = read("./components/ChatTodoDock.svelte");
    expect(dock.match(/<section class="dock"[^>]*use:toastKeepClear/g)?.length).toBe(2);
  });
});
